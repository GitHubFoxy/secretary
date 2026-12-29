package ru.scrtrbot.app

import android.content.Context
import android.graphics.Bitmap
import com.googlecode.tesseract.android.TessBaseAPI
import java.io.Closeable
import java.io.File
import java.io.IOException

internal class MenuOcr(context: Context) : Closeable {
    private val app = context.applicationContext
    private var engine: TessBaseAPI? = null
    private var closed = false

    @Synchronized
    fun read(bitmap: Bitmap): List<Pair<String, Int>> {
        if (closed || bitmap.isRecycled || bitmap.width.toLong() * bitmap.height > 8_000_000) return emptyList()
        return try {
            val api = engine ?: initialize() ?: return emptyList()
            val frame = if (bitmap.config == Bitmap.Config.ARGB_8888) bitmap
                else bitmap.copy(Bitmap.Config.ARGB_8888, false) ?: return emptyList()
            try {
                api.setImage(frame)
                val text = api.getUTF8Text() ?: return emptyList()
                val scores = api.wordConfidences() ?: return emptyList()
                if (scores.isEmpty() || scores.any { it < 60 }) emptyList() else parseMenu(text)
            } finally {
                if (frame !== bitmap) frame.recycle()
                api.clear()
            }
        } catch (_: IOException) {
            emptyList()
        } catch (_: RuntimeException) {
            emptyList()
        } catch (_: LinkageError) {
            emptyList()
        }
    }

    private fun initialize(): TessBaseAPI? {
        // TessBaseAPI needs a filesystem path. Only the bundled model goes to disk.
        val root = File(app.noBackupFilesDir, "menu-ocr-e16e5e03")
        val model = File(root, "tessdata/rus.traineddata")
        if (!model.isFile) {
            model.parentFile!!.mkdirs()
            val temp = File.createTempFile("rus", ".tmp", model.parentFile)
            try {
                app.assets.open("tessdata/rus.traineddata").use { input ->
                    temp.outputStream().use { input.copyTo(it) }
                }
                if (!temp.renameTo(model)) return null
            } finally {
                temp.delete()
            }
        }
        val api = TessBaseAPI()
        try {
            if (!api.init(root.absolutePath, "rus")) return null
            api.pageSegMode = TessBaseAPI.PageSegMode.PSM_SINGLE_BLOCK
            engine = api
            return api
        } finally {
            if (engine == null) api.recycle()
        }
    }

    @Synchronized
    override fun close() {
        closed = true
        engine?.recycle()
        engine = null
    }
}
