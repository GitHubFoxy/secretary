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
    }

    fun write(bytes: ByteArray) {
        require(bytes.size <= size - written)
        output.write(bytes)
        written += bytes.size
    }

    fun finish() {
        check(written == size)
        output.close()
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            check(resolver.update(uri, values, null, null) == 1)
        }
    }

    fun abort() {
        try { output.close() } finally {
            if (file == null) resolver.delete(uri, null, null)
            else { file.delete(); file.parentFile?.delete() }
        }
    }
}
