package com.monolith.monolink

import android.app.Activity
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress

@InvokeArg
class LanWifiArgs {
    var peerIpv4: String = ""
}

@TauriPlugin
class MonoLinkWifiPlugin(private val owner: Activity) : Plugin(owner) {
    private fun numericIpv4(raw: String): Inet4Address? {
        val parts = raw.split('.')
        if (parts.size != 4) return null
        val values = parts.map {
            if (it.length !in 1..3 || it.any { digit -> digit !in '0'..'9' }) return null
            it.toIntOrNull()?.takeIf { octet -> octet in 0..255 && octet.toString() == it } ?: return null
        }
        val privateIpv4 = values[0] == 10 || values[0] == 172 && values[1] in 16..31 ||
            values[0] == 192 && values[1] == 168
        if (!privateIpv4) return null
        return InetAddress.getByAddress(ByteArray(4) { values[it].toByte() }) as? Inet4Address
    }

    @Command
    fun probeLanWifi(invoke: Invoke) {
        val args = invoke.parseArgs(LanWifiArgs::class.java)
        val denied = "Connect to the same Wi-Fi network without a VPN to use LAN pairing."
        try {
            val peer = numericIpv4(args.peerIpv4) ?: throw IOException(denied)
            if (Build.VERSION.SDK_INT >= 37 && owner.applicationInfo.targetSdkVersion >= 37 &&
                ContextCompat.checkSelfPermission(owner, "android.permission.ACCESS_LOCAL_NETWORK") != PackageManager.PERMISSION_GRANTED) {
                throw IOException("Allow local network access to pair MONOLINK.")
            }
            val cm = owner.getSystemService(ConnectivityManager::class.java) ?: throw IOException(denied)
            val active = cm.activeNetwork ?: throw IOException(denied)
            val caps = cm.getNetworkCapabilities(active) ?: throw IOException(denied)
            val links = cm.getLinkProperties(active) ?: throw IOException(denied)
            val iface = links.interfaceName?.takeIf { it.isNotEmpty() } ?: throw IOException(denied)
            if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) {
                throw IOException(denied)
            }
            val matching = links.routes.filter { it.destination.contains(peer) }
            val maxPrefix = matching.maxOfOrNull { it.destination.prefixLength } ?: throw IOException(denied)
            val best = matching.filter { it.destination.prefixLength == maxPrefix }.singleOrNull()
                ?: throw IOException(denied)
            if (best.`interface` != iface || best.isDefaultRoute ||
                best.gateway?.let { !it.isAnyLocalAddress } == true) throw IOException(denied)
            val route = links.linkAddresses.singleOrNull { local ->
                val address = local.address as? Inet4Address ?: return@singleOrNull false
                local.prefixLength in 16..30 && numericIpv4(address.hostAddress ?: "") != null &&
                    address != peer && best.destination.prefixLength == local.prefixLength &&
                    best.destination.contains(address)
            } ?: throw IOException(denied)
            if (cm.activeNetwork != active || active.networkHandle == 0L) throw IOException(denied)
            invoke.resolve(JSObject()
                .put("networkHandle", active.networkHandle.toULong().toString())
                .put("interfaceName", iface)
                .put("localIpv4", route.address.hostAddress)
                .put("prefix", route.prefixLength)
                .put("peerIpv4", peer.hostAddress))
        } catch (e: IOException) {
            invoke.reject(e.message ?: denied)
        } catch (_: Exception) {
            invoke.reject(denied)
        }
    }

}
