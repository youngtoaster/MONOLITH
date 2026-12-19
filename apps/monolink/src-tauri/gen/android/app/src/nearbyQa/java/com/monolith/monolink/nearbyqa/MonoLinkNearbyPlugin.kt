package com.monolith.monolink.nearbyqa

import android.app.Activity
import android.content.pm.ApplicationInfo
import android.net.ConnectivityManager
import android.os.Build
import android.os.SystemClock
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray

@InvokeArg
class NearbyScanArgs {
    var scanId: String = ""
}

@TauriPlugin
class MonoLinkNearbyPlugin(private val activity: Activity) : Plugin(activity) {
    private val lifecycleOwner = activity as? LifecycleOwner
    private var observerRegistered = false
    private var scan: NearbyWifiDiscovery? = null
    private var scanId: String? = null
    private var phase = "stopped"
    private var rows = emptyList<CachedRow>()
    private val rejectedIds = linkedSetOf<String>()
    private val ephemeralId = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

    private data class CachedRow(val id: String, val label: String, val expiresAtElapsed: Long)

    private val lifecycleWatcher = object : DefaultLifecycleObserver {
        override fun onPause(owner: LifecycleOwner) = stopNative()
        override fun onStop(owner: LifecycleOwner) = stopNative()
        override fun onDestroy(owner: LifecycleOwner) {
            stopNative()
            owner.lifecycle.removeObserver(this)
            observerRegistered = false
        }
    }

    private fun eligiblePackage() =
        Build.VERSION.SDK_INT >= 34 &&
            activity.packageName == "com.monolith.monolink.nearbyqa" &&
            (activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0 &&
            lifecycleOwner != null && !activity.isDestroyed

    private fun foreground() = lifecycleOwner?.lifecycle?.currentState == Lifecycle.State.RESUMED

    private fun liveDiscovery(): NearbyWifiDiscovery {
        scan?.let { return it }
        val owner = requireNotNull(lifecycleOwner)
        if (!observerRegistered) {
            owner.lifecycle.addObserver(lifecycleWatcher)
            observerRegistered = true
        }
        return NearbyWifiDiscovery(activity.applicationContext, { foreground() }) { state, hints ->
            phase = when (state) {
                NearbyWifiDiscovery.State.SCANNING -> "scanning"
                NearbyWifiDiscovery.State.STOPPED -> "stopped"
                NearbyWifiDiscovery.State.PERMISSION_REQUIRED -> "permission"
                NearbyWifiDiscovery.State.UNAVAILABLE -> "unavailable"
            }
            val now = SystemClock.elapsedRealtime()
            rows = hints.map { CachedRow(it.candidateId, it.label, now + it.ttlMs.coerceIn(0L, 12_000L)) }
        }.also { scan = it }
    }

    private fun rememberCancelled(id: String) {
        if (!ephemeralId.matches(id)) return
        rejectedIds.add(id)
        if (rejectedIds.size > 32) rejectedIds.remove(rejectedIds.first())
    }

    private fun stopNative() {
        scanId?.let(::rememberCancelled)
        scanId = null
        phase = "stopped"
        rows = emptyList()
        scan?.stop()
    }

    private fun reply(id: String, active: Boolean): JSObject {
        val now = SystemClock.elapsedRealtime()
        val publicRows = JSONArray()
        if (active && phase == "scanning") {
            for (row in rows) {
                val ttl = row.expiresAtElapsed - now
                if (ttl > 0) {
                    publicRows.put(JSObject()
                        .put("candidateId", row.id)
                        .put("label", row.label)
                        .put("ttlMs", ttl.coerceAtMost(12_000L)))
                }
            }
        }
        return JSObject().put("scanId", id)
            .put("phase", if (active) phase else "stopped").put("rows", publicRows)
    }

    @Command
    fun capability(call: Invoke) = activity.runOnUiThread {
        call.resolve(JSObject().put("available", eligiblePackage()))
    }

    @Command
    fun startNearby(call: Invoke) {
        val id = call.parseArgs(NearbyScanArgs::class.java).scanId
        activity.runOnUiThread {
            if (!ephemeralId.matches(id) || rejectedIds.contains(id) || id == scanId ||
                !eligiblePackage() || !foreground() || phase == "scanning") {
                call.reject("Nearby discovery unavailable.")
            } else {
                scanId?.let(::rememberCancelled)
                scanId = id
                rows = emptyList()
                phase = "unavailable"
                val selected = activity.getSystemService(ConnectivityManager::class.java)?.activeNetwork
                try {
                    liveDiscovery().start(selected)
                    call.resolve(reply(id, scanId == id))
                } catch (_: RuntimeException) {
                    stopNative()
                    call.reject("Nearby discovery unavailable.")
                }
            }
        }
    }

    @Command
    fun pollNearby(call: Invoke) {
        val id = call.parseArgs(NearbyScanArgs::class.java).scanId
        activity.runOnUiThread {
            if (!foreground()) stopNative()
            call.resolve(reply(id, eligiblePackage() && scanId == id))
        }
    }

    @Command
    fun stopNearby(call: Invoke) {
        val id = call.parseArgs(NearbyScanArgs::class.java).scanId
        activity.runOnUiThread {
            rememberCancelled(id)
            if (scanId == id) stopNative()
            call.resolve()
        }
    }

    // Only the Rust plugin lifecycle uses this. No renderer permission/command.
    @Command
    fun stopForOwner(call: Invoke) = activity.runOnUiThread {
        stopNative()
        call.resolve()
    }
}
