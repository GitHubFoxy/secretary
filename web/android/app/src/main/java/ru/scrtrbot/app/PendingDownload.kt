package ru.scrtrbot.app

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import java.io.File
import java.io.OutputStream
import java.util.UUID

internal class PendingDownload(private val context: Context, val name: String, val size: Long) {
    companion object {
        private fun journal(context: Context) = context.getSharedPreferences("partial-downloads", Context.MODE_PRIVATE)

        // Recover only our unpublished files, never a completed download.
        fun recover(context: Context) {
            val prefs = journal(context)
            val resolver = context.contentResolver
            for ((id, value) in prefs.all) {
                try {
                    val uri = Uri.parse(value as String)
                    if (Build.VERSION.SDK_INT >= 29 && uri.authority == MediaStore.AUTHORITY) {
                        val pending = resolver.query(uri, arrayOf(MediaStore.MediaColumns.IS_PENDING), null, null, null)
                            ?.use { it.moveToFirst() && it.getInt(0) == 1 } ?: continue
                        if (pending) resolver.delete(uri, null, null)
                    } else {
                        val root = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: continue
                        val directory = File(root, UUID.fromString(id).toString())
                        if (!directory.deleteRecursively()) continue
                    }
                    prefs.edit().remove(id).apply()
                } catch (_: Exception) {
                    // External storage may be temporarily unavailable. Retry on next launch.
                }
            }
        }
    }

    val id = UUID.randomUUID().toString()
    val uri: Uri
    private val file: File?
    private val output: OutputStream
    private val resolver = context.contentResolver
    private var written = 0L

    init {
        require(size >= 0 && name.isNotBlank() && name != "." && name != ".." &&
            name.toByteArray().size <= 200 && name.none { it == '/' || it == '\\' || it.isISOControl() })
        if (Build.VERSION.SDK_INT >= 29) {
            file = null
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, MimeTypeMap.getSingleton()
                    .getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            uri = checkNotNull(resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
            try { output = checkNotNull(resolver.openOutputStream(uri)) }
            catch (e: Exception) { resolver.delete(uri, null, null); throw e }
        } else {
            val directory = File(checkNotNull(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)), id)
            check(directory.mkdirs())
            file = File(directory, name)
            uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file)
            output = file.outputStream()
        }
        if (!journal(context).edit().putString(id, uri.toString()).commit()) {
            abort()
            error("Не удалось зарегистрировать загрузку")
        }
    }

    fun write(bytes: ByteArray) {
        require(bytes.size <= size - written)
        output.write(bytes)
        written += bytes.size
    }

    fun finish(): String {
        check(written == size)
        output.close()
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            check(resolver.update(uri, values, null, null) == 1)
        }
        journal(context).edit().remove(id).commit()
        return resolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)
            ?.use { if (it.moveToFirst()) it.getString(0) else null } ?: name
    }

    fun abort() {
        try { output.close() } finally {
            if (file == null) resolver.delete(uri, null, null)
            else { check(file.delete() || !file.exists()); file.parentFile?.delete() }
            journal(context).edit().remove(id).apply()
        }
    }
}
