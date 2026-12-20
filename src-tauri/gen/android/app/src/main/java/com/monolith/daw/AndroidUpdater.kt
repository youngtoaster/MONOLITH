package com.monolith.daw

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Invoke
import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import kotlin.concurrent.thread

@InvokeArg
class UpdateArgs {
    var version = ""
    var digest = ""
    var size = 0L
}

internal object AndroidUpdater {
    private val busy = AtomicBoolean()
    private val hosts = setOf("github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com")

    fun install(owner: Activity, invoke: Invoke) {
        val args = invoke.parseArgs(UpdateArgs::class.java)
        if (!busy.compareAndSet(false, true)) {
            invoke.reject("An update is already downloading.")
            return
        }
        owner.runOnUiThread {
            try {
                if (!owner.packageManager.canRequestPackageInstalls()) {
                    owner.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + owner.packageName)))
                    busy.set(false)
                    invoke.reject("Allow installs from MONOLITH in Android settings, then tap Install Android update again.")
                    return@runOnUiThread
                }
                thread(name = "monolith-update") {
                    try {
                        val apk = download(owner, args)
                        val uri = FileProvider.getUriForFile(owner, owner.packageName + ".fileprovider", apk)
                        owner.runOnUiThread {
                            try {
                                check(!owner.isDestroyed && !owner.isFinishing)
                                owner.startActivity(Intent(Intent.ACTION_VIEW)
                                    .setDataAndType(uri, "application/vnd.android.package-archive")
                                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                                invoke.resolve()
                            } catch (_: Exception) {
                                invoke.reject("Android could not open the installer.")
                            } finally {
                                busy.set(false)
                            }
                        }
                    } catch (e: Exception) {
                        busy.set(false)
                        invoke.reject(if (e is IllegalArgumentException) e.message ?: "Invalid update." else "Update download failed. Check storage and connectivity, then retry.")
                    }
                }
            } catch (_: Exception) {
                busy.set(false)
                invoke.reject("Check Android's Install unknown apps permission for MONOLITH.")
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun download(owner: Activity, args: UpdateArgs): File {
        val version = args.version
        require(version.matches(Regex("""[0-9]{1,9}(\.[0-9]{1,9}){2}""")) &&
            args.digest.matches(Regex("[0-9a-f]{64}")) && args.size in 1L..536870912L) { "Invalid Android release metadata." }
        val folder = File(owner.cacheDir, "updates").apply { mkdirs() }
        val tmp = File(folder, "download.tmp.apk")
        val apk = File(folder, "monolith.apk")
        var url = URL("https://github.com/youngtoaster/MONOLITH/releases/download/v$version/Monolith-Setup-$version-android.apk")
        try {
            repeat(5) {
                require(url.protocol == "https" && url.host in hosts && url.userInfo == null && url.port in listOf(-1, 443)) { "Unexpected download host." }
                val conn = url.openConnection() as HttpsURLConnection
                try {
                    conn.instanceFollowRedirects = false
                    conn.connectTimeout = 15000
                    conn.readTimeout = 30000
                    conn.setRequestProperty("Accept-Encoding", "identity")
                    val status = conn.responseCode
                    if (status in listOf(301, 302, 303, 307, 308)) {
                        url = URL(url, requireNotNull(conn.getHeaderField("Location")))
                        return@repeat
                    }
                    require(status == 200) { "Update unavailable (HTTP $status)." }
                    val hash = MessageDigest.getInstance("SHA-256")
                    var total = 0L
                    conn.inputStream.use { input ->
                        tmp.outputStream().use { output ->
                            val buffer = ByteArray(65536)
                            while (true) {
                                val n = input.read(buffer)
                                if (n < 0) break
                                total += n
                                require(total <= args.size) { "Unexpected update size." }
                                hash.update(buffer, 0, n)
                                output.write(buffer, 0, n)
                            }
                        }
                    }
                    require(total == args.size && hash.digest().joinToString("") { "%02x".format(it) } == args.digest) { "Update integrity check failed." }
                    val pm = owner.packageManager
                    val current = pm.getPackageInfo(owner.packageName, PackageManager.GET_SIGNATURES)
                    val candidate = requireNotNull(pm.getPackageArchiveInfo(tmp.absolutePath, PackageManager.GET_SIGNATURES)) { "Invalid APK." }
                    require(candidate.packageName == current.packageName && candidate.versionName == version &&
                        candidate.versionCode > current.versionCode && !current.signatures.isNullOrEmpty() &&
                        current.signatures?.toSet() == candidate.signatures?.toSet()) { "APK version or signing identity does not match." }
                    check(tmp.renameTo(apk))
                    return apk
                } finally {
                    conn.disconnect()
                }
            }
            error("Too many redirects")
        } finally {
            tmp.delete()
        }
    }
}
