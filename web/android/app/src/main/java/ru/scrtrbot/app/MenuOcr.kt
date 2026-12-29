package ru.scrtrbot.app

import android.content.Context
import android.graphics.Bitmap
import com.googlecode.tesseract.android.TessBaseAPI
import com.googlecode.tesseract.android.TessBaseAPI.PageIteratorLevel.RIL_TEXTLINE
import com.googlecode.tesseract.android.TessBaseAPI.PageIteratorLevel.RIL_WORD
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
                api.getUTF8Text() ?: return emptyList()
                parseMenu(recognizedLines(api, frame.height))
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

    private fun recognizedLines(api: TessBaseAPI, height: Int): List<MenuLine> {
        val iterator = api.resultIterator ?: return emptyList()
        try {
            val lines = mutableListOf<MenuLine>()
            val words = StringBuilder()
            var reliable = true
            iterator.begin()
            do {
                val word = iterator.getUTF8Text(RIL_WORD) ?: return emptyList()
                if (words.isNotEmpty()) words.append(' ')
                words.append(word)
                if (words.length > 256 || lines.size >= 100) return emptyList()
                if (iterator.confidence(RIL_WORD) !in 60f..100f) reliable = false
                if (iterator.isAtFinalElement(RIL_TEXTLINE, RIL_WORD)) {
                    val bounds = iterator.getBoundingRect(RIL_TEXTLINE)
                    lines.add(MenuLine(words.toString(), reliable && bounds.top > 0 && bounds.bottom < height))
                    words.clear()
                    reliable = true
                }
            } while (iterator.next(RIL_WORD))
            return lines
        } finally {
            iterator.delete()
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
