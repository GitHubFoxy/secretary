package ru.scrtrbot.app

import android.accessibilityservice.AccessibilityService
import android.annotation.TargetApi
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.view.MotionEvent
import android.view.accessibility.AccessibilityEvent
import android.graphics.PixelFormat
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo as Node
import android.view.accessibility.AccessibilityWindowInfo as Window
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors

@TargetApi(34)
internal class MenuFrames(
    private val service: ActionService, private val app: SelectedApp,
    private val trusted: () -> Boolean, private val revoke: () -> Unit
) {
    private val pkg = app.component.packageName
    private val grant = FrameGrant()
    private val ui = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val manager = service.getSystemService(WindowManager::class.java)
    private var preview: LinearLayout? = null
    private var pending: PluginCall? = null
    private var pinned: Int? = null
    private var previous: MenuFramePage? = null
    private var launching = false
    @Volatile private var closed = false
    private var expires = 0L
    private var end = 0L

    init {
        service.frameWindowChange = change@{ id, changes ->
            // Reject even if a different application has already switched back.
            val focus = AccessibilityEvent.WINDOWS_CHANGE_ACTIVE or AccessibilityEvent.WINDOWS_CHANGE_FOCUSED
            if (pinned != null && !launching && (changes and focus != 0 || id == pinned)) {
                fail("window_changed")
                return@change
            }
            // Dismissing Secretary’s consent dialog also moves focus. Before
            // launch the activity lifecycle handles leaving Secretary.
            if (launching && changes and focus != 0) checkRoot { node ->
                if (node != null && node.packageName != pkg && node.packageName != service.packageName)
                    fail("window_changed")
            }
        }
    }

    fun paused() {
        if (!launching && pinned == null) fail("window_changed")
    }

    private fun checkRoot(then: (Node?) -> Unit) {
        if (closed) return
        worker.execute {
            val node = try { root() } catch (_: RuntimeException) { null }
            ui.post { if (!closed) then(node) }
        }
    }

    private fun root(): Node? {
        val window = service.windows.singleOrNull { it.type == Window.TYPE_APPLICATION } ?: return null
        if (!window.isActive || !window.isFocused || window.isInPictureInPictureMode) return null
        return service.rootInActiveWindow?.takeIf { it.windowId == window.id && !it.isPassword }
    }

    private fun allowed() = !closed && service.unlocked() && service.stopVisible() && trusted()
    private fun timely() = System.currentTimeMillis() < expires && SystemClock.elapsedRealtime() < end
    private fun valid() = pending != null && pinned != null && timely() && allowed() && timely()

    fun close() {
        if (closed) return
        closed = true
        service.frameWindowChange = null
        worker.shutdown()
        previous = null
        finish(blocked("authorization"))
    }

    private fun blocked(reason: String) = JSObject().put("status", "blocked").put("reason", reason)

    private fun finish(result: JSObject) {
        ui.removeCallbacksAndMessages(null)
        preview?.let { if (it.isAttachedToWindow) manager.removeViewImmediate(it) }
        preview = null
        val call = pending
        pending = null
        call?.resolve(result)
    }

    private fun fail(reason: String) {
        if (closed) return
        finish(blocked(if (pending != null && !timely()) "expired" else reason))
        revoke()
    }

    fun execute(call: PluginCall, action: String, expiry: Long) {
        if (closed || pending != null || !grant.begin(action, call.data.keys().asSequence().toSet())) {
            call.resolve(blocked("authorization"))
            return
        }
        pending = call
        expires = expiry
        val timeout = (expiry - System.currentTimeMillis()).coerceIn(0L, 15000L)
        end = SystemClock.elapsedRealtime() + timeout
        ui.postDelayed({ fail("expired") }, timeout)
        if (!allowed() || !timely()) return fail("authorization")
        if (action == "open") {
            checkRoot { source ->
                val intent = service.packageManager.getLaunchIntentForPackage(pkg)
                if (intent?.component != app.component || source?.packageName != service.packageName ||
                    !allowed() || !timely()) return@checkRoot fail("authorization")
                launching = true
                try { service.startActivity(intent) } catch (_: RuntimeException) { return@checkRoot fail("authorization") }
                ui.postDelayed(::awaitApp, 200)
            }
        } else if (action == "screenshot") capture()
        else read { page ->
            val list = page.list
            if (page != previous || !page.forward || list.windowId != pinned ||
                list.packageName != pkg || !list.isScrollable || list.actionList.none { it.id == Node.ACTION_SCROLL_FORWARD } ||
                !valid() || !list.performAction(Node.ACTION_SCROLL_FORWARD)) return@read fail("screen_changed")
            ui.postDelayed(::capture, 900)
        }
    }

    private fun awaitApp(): Unit = checkRoot { n ->
        if (!allowed() || !timely()) return@checkRoot fail("authorization")
        if (pinned == null && (n == null || n.packageName == service.packageName)) {
            ui.postDelayed(::awaitApp, 120)
            return@checkRoot
        }
        if (n == null || n.packageName != pkg || pinned != null && pinned != n.windowId) return@checkRoot fail("window_changed")
        pinned = n.windowId
        if (!valid()) return@checkRoot fail("window_changed")
        launching = false
        grant.opened()
        finish(JSObject().put("status", "verified").put("screen", UUID.randomUUID().toString()).put("elements", JSArray()))
    }

    private fun read(then: (MenuFramePage) -> Unit) {
        if (!valid()) return fail("window_changed")
        val id = pinned
        worker.execute {
            val page = try {
                root()?.takeIf { it.refresh() && it.windowId == id && it.packageName == pkg }
                    ?.let { MenuFramePage.read(it) { !closed && timely() } }
                    ?.takeIf { !closed && root()?.let { n -> n.windowId == id && n.packageName == pkg } == true }
            } catch (_: RuntimeException) { null }
            ui.post {
                if (!valid()) fail("window_changed")
                else if (page == null) fail("unsupported_layout")
                else then(page)
            }
        }
    }

    private fun capture() = read { page ->
        if (page == previous) return@read fail("screen_changed")
        try {
            service.takeScreenshotOfWindow(requireNotNull(pinned), service.mainExecutor,
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onFailure(errorCode: Int) = fail("protected")
                    override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                        val buffer = result.hardwareBuffer
                        val image = try {
                            if (!valid()) return fail("window_changed")
                            Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)
                        } catch (_: RuntimeException) { null } finally { buffer.close() }
                        if (image == null) return fail("protected")
                        worker.execute {
                            val jpeg = try { encode(image, page) } catch (_: RuntimeException) { null }
                                finally { image.recycle() }
                            ui.post {
                                if (jpeg == null) fail("protected")
                                else read { after ->
                                    if (after != page) fail("screen_changed") else show(page, jpeg)
                                }
                            }
                        }
                    }
                })
        } catch (_: RuntimeException) { fail("protected") }
    }

    private fun encode(image: Bitmap, page: MenuFramePage): ByteArray? {
        if (closed || image.width != page.frame.width() || image.height != page.frame.height()) return null
        val box = page.area
        val part = Bitmap.createBitmap(image, box.left, box.top, box.width(), box.height())
        val source = try { part.copy(Bitmap.Config.ARGB_8888, false) ?: return null }
            finally { if (part !== image) part.recycle() }
        val pixels = Bitmap.createBitmap(box.width(), box.height(), Bitmap.Config.ARGB_8888)
        try {
            val canvas = Canvas(pixels)
            canvas.drawColor(Color.WHITE)
            for (rect in page.glyphs) {
                if (closed || !timely()) return null
                val samples = IntArray(rect.width() * rect.height())
                source.getPixels(samples, 0, rect.width(), rect.left, rect.top, rect.width(), rect.height())
                if (!plainGlyph(samples)) return null
                canvas.drawBitmap(source, rect, rect, null)
            }
        } finally { source.recycle() }
        try {
            for (quality in listOf(88, 75, 60, 45)) {
                if (closed || !timely()) return null
                val bytes = ByteArrayOutputStream()
                if (!pixels.compress(Bitmap.CompressFormat.JPEG, quality, bytes)) return null
                if (bytes.size() <= 337500) return bytes.toByteArray()
            }
            return null
        } finally { pixels.recycle() }
    }

    private fun show(page: MenuFramePage, jpeg: ByteArray) {
        val digest = MessageDigest.getInstance("SHA-256").digest(jpeg)
        if (!grant.distinct(Base64.encodeToString(digest, Base64.NO_WRAP))) return fail("screen_changed")
        val bitmap = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size) ?: return fail("protected")
        val panel = LinearLayout(service).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            isSaveEnabled = false
            importantForAccessibility = LinearLayout.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }
        panel.addView(TextView(service).apply {
            setTextColor(Color.WHITE)
            text = "Передать этот кадр через Host модели Secretary? Провайдер может его хранить. Если видны личные данные, нажмите СТОП."
        })
        val picture = ImageView(service).apply {
            scaleType = ImageView.ScaleType.FIT_CENTER
            setImageBitmap(bitmap)
        }
        panel.addView(picture, LinearLayout.LayoutParams(-1, 0, 1f))
        fun visible(): Boolean {
            val rect = Rect()
            return preview === panel && picture.isShown && picture.width > 0 &&
                picture.height >= 120 * service.resources.displayMetrics.density &&
                picture.getLocalVisibleRect(rect) && rect == Rect(0, 0, picture.width, picture.height)
        }
        val stop = Button(service).apply {
            text = "СТОП"
            setOnClickListener { fail("authorization") }
        }
        val allow = Button(service).apply {
            text = "Разрешить кадр"
            isEnabled = false
            setOnTouchListener { _, event ->
                event.flags and MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED != 0
            }
            filterTouchesWhenObscured = true
            setOnClickListener {
                if (!isEnabled || !visible()) return@setOnClickListener fail("protected")
                isEnabled = false
                read { checked ->
                    if (checked != page || !valid()) return@read fail("screen_changed")
                    previous = page
                    val more = grant.approved(page.forward)
                    val data = Base64.encodeToString(jpeg, Base64.NO_WRAP)
                    ui.post {
                        if (!valid() || !visible()) fail("window_changed")
                        else finish(JSObject().put("status", "verified").put("image", data).put("more", more))
                    }
                }
            }
        }
        panel.addView(allow)
        panel.addView(stop)
        val params = WindowManager.LayoutParams(-1, -1, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_SECURE, PixelFormat.OPAQUE)
        preview = panel
        try {
            manager.addView(panel, params)
            ui.postDelayed({
                if (visible() && valid()) allow.isEnabled = true else fail("protected")
            }, 500)
        } catch (_: RuntimeException) { fail("protected") }
    }
}
