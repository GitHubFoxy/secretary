package ru.scrtrbot.app

import android.content.Context
import android.graphics.*
import android.view.MotionEvent
import android.view.View
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import kotlin.math.*

class HomeMap(context: Context, private val center: JSONObject, private val map: Boolean) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private var tile: Bitmap? = null
    private val n = 32768
    private var x = (center.getDouble("lon") + 180) / 360 * n
    private var y = (1 - asinh(tan(Math.toRadians(center.getDouble("lat")))) / PI) / 2 * n
    var ready = !map
        private set

    init {
        if (map) load()
    }

    private fun load() {
        ready = false
        tile = null
        invalidate()
        val path = "https://tile.openstreetmap.org/15/${floor(x).toInt()}/${floor(y).toInt()}.png"
        Thread {
            val result = runCatching {
                val request = Request.Builder().header("User-Agent", "SecretaryApp/1.1 (ru.scrtrbot.app)").url(path).build()
                OkHttpClient().newCall(request).execute().use { BitmapFactory.decodeStream(it.body!!.byteStream()) }
            }.getOrNull()
            post {
                tile = result
                ready = result != null
                invalidate()
                if (!ready) android.widget.Toast.makeText(context, "Карта недоступна", android.widget.Toast.LENGTH_LONG).show()
            }
        }.start()
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (!map || !ready) return false
        if (event.action == MotionEvent.ACTION_UP) {
            val size = min(width, height)
            x = (x + (event.x - width / 2f) / size).coerceIn(0.0, n - 0.00001)
            y = (y + (event.y - height / 2f) / size).coerceIn(0.0, n - 0.00001)
            center.put("lon", x / n * 360 - 180).put("lat", Math.toDegrees(atan(sinh(PI * (1 - 2 * y / n)))))
            load()
        }
        return true
    }

    override fun onDraw(canvas: Canvas) {
        canvas.drawColor(Color.rgb(228, 238, 245))
        val cx = width / 2f
        val cy = height / 2f
        val size = min(width, height)
        tile?.let {
            val left = cx - (x % 1).toFloat() * size
            val top = cy - (y % 1).toFloat() * size
            canvas.drawBitmap(it, null, RectF(left, top, left + size, top + size), null)
        }
        val radius = if (map) HOME_RADIUS * size * n / (40075017 * cos(Math.toRadians(center.getDouble("lat")))).toFloat()
            else size * 0.4f
        paint.color = 0x443070ee
        canvas.drawCircle(cx, cy, radius, paint)
        paint.color = Color.rgb(32, 90, 182)
        canvas.drawCircle(cx, cy, 10f, paint)
    }
}
