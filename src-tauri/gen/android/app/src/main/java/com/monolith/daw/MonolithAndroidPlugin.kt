package com.monolith.daw

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import java.io.File
import java.io.IOException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

@InvokeArg
class BrowserArgs {
    var url: String = ""
}

@InvokeArg
class PickArgs {
    var title: String = "Choose a file"
    var kind: String = ""
    var multiple: Boolean = false
}

@InvokeArg
class MessageArgs {
    var title: String = ""
    var message: String = ""
    var confirm: Boolean = false
}

@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone")])
class MonolithAndroidPlugin(private val owner: Activity) : Plugin(owner) {
    @Command
    fun installUpdate(invoke: Invoke) = AndroidUpdater.install(owner, invoke)

    private val choosing = AtomicBoolean(false)
    private val requestingPermission = AtomicBoolean(false)

    @Command
    fun openExternal(invoke: Invoke) {
        val args = invoke.parseArgs(BrowserArgs::class.java)
        val uri = Uri.parse(args.url)
        if (uri.scheme !in listOf("http", "https") || uri.host.isNullOrBlank() ||
            args.url.any { it.isWhitespace() || it.isISOControl() }) {
            invoke.reject("Only valid HTTP and HTTPS links are supported.")
            return
        }
        owner.runOnUiThread {
            try {
                owner.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
                invoke.resolve()
            } catch (_: Exception) {
                invoke.reject("No browser could open this link.")
            }
        }
    }

    @Command
    fun message(invoke: Invoke) {
        val args = invoke.parseArgs(MessageArgs::class.java)
        owner.runOnUiThread {
            val builder = AlertDialog.Builder(owner).setTitle(args.title).setMessage(args.message)
                .setPositiveButton("OK") { _, _ -> invoke.resolve(JSObject().put("accepted", true)) }
                .setOnCancelListener { invoke.resolve(JSObject().put("accepted", false)) }
            if (args.confirm) {
                builder.setNegativeButton("Cancel") { _, _ -> invoke.resolve(JSObject().put("accepted", false)) }
            }
            try {
                builder.show()
            } catch (_: Exception) {
                invoke.reject("Android could not show the prompt.")
            }
        }
    }

    private fun microphoneGranted(): Boolean =
        ContextCompat.checkSelfPermission(owner, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    @Command
    fun requestMicrophone(invoke: Invoke) {
        if (microphoneGranted()) {
            invoke.resolve(JSObject().put("granted", true))
            return
        }
        if (!requestingPermission.compareAndSet(false, true)) {
            invoke.reject("A microphone permission prompt is already open.")
            return
        }
        owner.runOnUiThread {
            try {
                requestPermissionForAlias("microphone", invoke, "microphoneAnswer")
            } catch (_: Exception) {
                requestingPermission.set(false)
                invoke.reject("Android could not request microphone permission.")
            }
        }
    }

    @PermissionCallback
    fun microphoneAnswer(invoke: Invoke) {
        requestingPermission.set(false)
        invoke.resolve(JSObject().put("granted", microphoneGranted()))
    }

    @Command
    fun pickDocuments(invoke: Invoke) {
        val args = invoke.parseArgs(PickArgs::class.java)
        if (args.kind !in listOf("audio", "project", "fl")) {
            invoke.reject("Unknown file picker type.")
            return
        }
        if (!choosing.compareAndSet(false, true)) {
            invoke.reject("A file picker is already open.")
            return
        }
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            type = "*/*"
            if (args.kind == "audio") putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("audio/*", "application/ogg", "video/mp4"))
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, args.multiple)
            putExtra(Intent.EXTRA_TITLE, args.title)
        }
        owner.runOnUiThread {
            try {
                startActivityForResult(invoke, picker, "documentsAnswer")
            } catch (_: Exception) {
                choosing.set(false)
                invoke.reject("Android Files could not open.")
            }
        }
    }

    @ActivityCallback
    fun documentsAnswer(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            choosing.set(false)
            invoke.resolve(JSObject().put("paths", JSONArray()))
            return
        }
        val args = invoke.parseArgs(PickArgs::class.java)
        val data = result.data ?: return
        val uris = linkedSetOf<Uri>()
        val clip = data.clipData
        if (clip != null) {
            if (clip.itemCount > 24 || (!args.multiple && clip.itemCount > 1)) {
                choosing.set(false)
                invoke.reject("Choose fewer files at a time.")
                return
            }
            repeat(clip.itemCount) { i -> clip.getItemAt(i)?.uri?.let { uris.add(it) } }
        }
        data.data?.let { uris.add(it) }
        if (uris.size > (if (args.multiple) 24 else 1) || uris.any { it.scheme != "content" }) {
            choosing.set(false)
            invoke.reject("Choose documents from the Android file picker.")
            return
        }

        Thread({
            val cache = File(owner.cacheDir, "monolith-saf")
            val stage = File(cache, UUID.randomUUID().toString())
            var total = 0L
            try {
                check(cache.exists() || cache.mkdirs())
                val now = System.currentTimeMillis()
                cache.listFiles()?.filter { it.isDirectory && now - it.lastModified() > 86400000L }
                    ?.forEach { it.deleteRecursively() }
                check(stage.mkdir())
                val paths = JSONArray()
                uris.forEachIndexed { i, uri ->
                    val folder = File(stage, i.toString()).apply { check(mkdir()) }
                    val name = documentName(uri, args.kind)
                    val path = File(folder, name)
                    val input = owner.contentResolver.openInputStream(uri) ?: throw IOException("Cannot read document")
                    input.use { source ->
                        path.outputStream().buffered().use { dest ->
                            val bytes = ByteArray(65536)
                            while (true) {
                                val read = source.read(bytes)
                                if (read < 0) break
                                total += read
                                if (total > 512L * 1024 * 1024) throw IOException("Selected documents exceed 512 MiB per import.")
                                dest.write(bytes, 0, read)
                            }
                        }
                    }
                    paths.put(path.absolutePath)
                }
                invoke.resolve(JSObject().put("paths", paths))
            } catch (err: Exception) {
                stage.deleteRecursively()
                invoke.reject(err.message ?: "Unable to copy the chosen documents.")
            } finally {
                choosing.set(false)
            }
        }, "MONOLITH Documents").start()
    }

    private fun documentName(uri: Uri, kind: String): String {
        val name = owner.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
            ?: throw IOException("The document provider did not return a name.")
        val ext = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
        val extensions = when (kind) {
            "audio" -> setOf("wav", "mp3", "flac", "ogg", "opus", "m4a", "aac", "aif", "aiff", "caf")
            "fl" -> setOf("flp")
            else -> setOf("monolith", "flp")
        }
        if (ext !in extensions) throw IOException("The chosen document format is not supported here.")
        val base = name.substringBeforeLast('.').take(72).map { ch ->
            if (ch.isLetterOrDigit() || ch in listOf(' ', '-', '_')) ch else '_'
        }.joinToString("").trim().ifBlank { "Audio" }
        return "${base}.${ext}"
    }
}
