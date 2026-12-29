package ru.scrtrbot.app

import android.accessibilityservice.AccessibilityService
import android.annotation.TargetApi
import android.app.Activity
import android.app.AlertDialog
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.graphics.PixelFormat
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo as Node
import android.view.accessibility.AccessibilityWindowInfo as Window
import android.widget.Button
import android.widget.Toast
import java.util.concurrent.Executors

/** No display capture, coordinate gestures, or fallbacks to another package. */
@TargetApi(34)
internal class MenuScan(
    private val activity: Activity,
    private val service: ActionService,
    private val app: SelectedApp,
    private val trusted: () -> Boolean,
    private val complete: (String, List<Pair<String, Int>>) -> Unit
) {
    private val pkg = app.component.packageName
    private val ui = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val manager = service.getSystemService(WindowManager::class.java)
    private var engine: MenuOcr? = null
    private val pages = MenuPages()
    private var pinned: Int? = null
    private var lastPage: List<Pair<String, Int>>? = null
    private var retry = 0
    private var arrived = false
    private var owned = false
    @Volatile private var closed = false
    private var start: Button? = null
    private var dialog: AlertDialog? = null

    fun cancel() = finish("cancelled")

    private fun finish(reason: String) {
        if (closed) return
        closed = true
        ui.removeCallbacksAndMessages(null)
        dialog?.dismiss()
        hideStart()
        if (owned) {
            if (reason != "cancelled") Toast.makeText(activity,
                "Чтение завершено. Вернитесь в Secretary", Toast.LENGTH_LONG).show()
            service.menuWindowCheck = null
            service.stopControl()
        }
        worker.execute { engine?.close() }
        worker.shutdown()
        val keep = reason in setOf("end", "unchanged", "limit", "partial")
        complete(reason, if (keep && trusted()) pages.items else emptyList())
    }

    private fun hideStart() {
        start?.let { if (it.isAttachedToWindow) manager.removeViewImmediate(it) }
        start = null
    }

    fun confirm() {
        dialog = AlertDialog.Builder(activity)
            .setTitle("Прочитать меню Rostic’s?")
            .setMessage("Только окно Rostic’s. Откройте публичное меню и нажмите «Читать меню». Secretary будет снимать и прокручивать его до 20 экранов. Распознавание на телефоне. Кадры не сохраняются и не отправляются. В Secretary вернутся только названия и цены. Не открывайте профиль и оплату. Смена приложения или СТОП завершает чтение.")
            .setNegativeButton("Отмена") { _, _ -> cancel() }
            .setOnCancelListener { cancel() }
            .setPositiveButton("Открыть Rostic’s") { _, _ -> launch() }
            .show().also { it.getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true }
    }

    fun paused() { if (!owned) cancel() }

    private fun launch() {
        if (closed || !trusted() || MainActivity.resumed !== activity ||
            SelectedApp.resolve(activity, pkg) != app || !service.beginConsent(::cancel)) return cancel()
        owned = true
        if (!service.showStop()) return cancel()
        val intent = activity.packageManager.getLaunchIntentForPackage(pkg)
        if (intent?.component != app.component) return cancel()
        try {
            activity.startActivity(intent)
            ui.postDelayed({ finish("timeout") }, 120000)
            ui.postDelayed({ awaitWindow(30) }, 200)
        } catch (_: RuntimeException) { cancel() }
    }

    private fun root(): Node? {
        if (closed || !service.unlocked() || !service.stopVisible() || !trusted() ||
            SelectedApp.resolve(activity,pkg) != app) return null
        val window = service.windows.singleOrNull { it.type == Window.TYPE_APPLICATION } ?: return null
        if (!window.isActive || !window.isFocused || window.isInPictureInPictureMode ||
            (pinned != null && window.id != pinned)) return null
        return service.rootInActiveWindow?.takeIf {
            it.windowId == window.id && it.packageName?.toString() == pkg && it.refresh() && !it.isPassword
        }
    }

    private fun awaitWindow(left: Int) {
        if (closed) return
        if (root() == null) {
            if (arrived || left == 0) return cancel()
            ui.postDelayed({ awaitWindow(left - 1) }, 200)
            return
        }
        arrived = true
        if (start != null || pinned != null) return
        service.menuWindowCheck = { if (root() == null) cancel() }
        val button = Button(service).apply {
            text = "Читать меню"
            filterTouchesWhenObscured = true
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.rgb(0, 94, 86))
            setOnClickListener {
                if (closed || pinned != null) return@setOnClickListener
                pinned = root()?.windowId ?: return@setOnClickListener cancel()
                hideStart()
                ui.postDelayed(::capture, 400)
            }
        }
        start = button
        val params = WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT)
        params.gravity = Gravity.TOP or Gravity.START
        try { manager.addView(button, params) } catch (_: RuntimeException) { cancel() }
    }

    private fun capture() {
        val current = root() ?: return cancel()
        val view = scanList(current) ?: return finish("unsupported")
        val window = current.windowId
        if (window != pinned) return cancel()
        try {
            service.takeScreenshotOfWindow(window, service.mainExecutor,
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onFailure(errorCode: Int) = finish("capture_denied")
                    override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                        val buffer = result.hardwareBuffer
                        val image = try {
                            if (!samePage(view)) return cancel()
                            Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)
                        } catch (_: RuntimeException) { null } finally { buffer.close() }
                        if (image == null) return finish("capture_denied")
                        if (image.width != view.width || image.height != view.height) {
                            image.recycle()
                            return finish("unsupported")
                        }
                        worker.execute {
                            val items = try {
                                if (closed) return@execute
                                val box = view.area
                                val crop = Bitmap.createBitmap(image, box.left, box.top, box.width(), box.height())
                                val pixels = try { crop.copy(Bitmap.Config.ARGB_8888, false) ?: error("bitmap") }
                                    finally { if (crop !== image) crop.recycle() }
                                try {
                                    val ocr = engine ?: MenuOcr(activity.applicationContext).also { engine = it }
                                    if (closed) return@execute
                                    ocr.read(pixels)
                                } finally { pixels.recycle() }
                            } catch (_: Exception) { null } finally { image.recycle() }
                            ui.post { if (items == null) finish("ocr_error") else next(items, view) }
                        }
                    }
                })
        } catch (_: RuntimeException) { finish("capture_denied") }
    }

    private fun samePage(view: MenuWindow) = root()?.let { scanList(it) } == view

    private fun next(items: List<Pair<String, Int>>, view: MenuWindow) {
        val current = root() ?: return cancel()
        val checked = scanList(current) ?: return finish("unsupported")
        if (checked != view) return cancel()
        if (items == lastPage && retry++ < 2) {
            ui.postDelayed(::capture, 1200)
            return
        }
        retry = 0
        lastPage = items
        pages.add(items)?.let { return finish(if (it == "unreadable" && pages.count > 0) "partial" else it) }
        // Only a unique native scroll action. Never fall back to a tap or arbitrary swipe.
        val list = checked.list
        if (root() == null || !list.refresh() || list.windowId != pinned) return cancel()
        if (list.actionList.none { it.id == Node.ACTION_SCROLL_FORWARD })
            return finish(if (pages.count > 1 && list.actionList.any { it.id == Node.ACTION_SCROLL_BACKWARD }) "end" else "partial")
        if (!list.performAction(Node.ACTION_SCROLL_FORWARD)) return finish("partial")
        ui.postDelayed(::capture, 900)
    }

    private data class MenuWindow(val list: Node, val title:String, val area:Rect, val width:Int, val height:Int)
    private fun scanList(current: Node): MenuWindow? {
        val frame = Rect()
        current.window?.getBoundsInScreen(frame) ?: return null
        if (frame.isEmpty) return null
        val guard = MenuGuard(BuildConfig.CONTROL_LAB)
        val queue = ArrayDeque<Node>()
        queue.add(current)
        var list: Node? = null
        var visited = 0
        while (queue.isNotEmpty()) {
            val node = queue.removeFirst()
            if (++visited > 500 || node.windowId != pinned || node.packageName?.toString() != pkg ||
                node.isPassword || node.isEditable || node.isAccessibilityDataSensitive) return null
            if (!node.isVisibleToUser) continue
            val bounds = Rect()
            node.getBoundsInScreen(bounds)
            val heading = !node.isClickable && !node.isLongClickable && !bounds.isEmpty && bounds.top >= frame.top &&
                bounds.bottom <= frame.top + frame.height() / 4 && (node.isHeading || node.className == "android.widget.TextView")
            guard.see(node.text?.toString().orEmpty(), heading, bounds.bottom)
            guard.see(node.contentDescription?.toString().orEmpty(), heading, bounds.bottom)
            if (node.isScrollable && node.actionList.any { it.id == Node.ACTION_SCROLL_FORWARD || it.id == Node.ACTION_SCROLL_BACKWARD }) {
                if (list != null) return null
                list = node
            }
            if (node.childCount + queue.size > 500) return null
            for (i in 0 until node.childCount) queue.add(node.getChild(i) ?: return null)
        }
        val area = Rect()
        list?.getBoundsInScreen(area) ?: return null
        if (!area.intersect(frame) || area.width() < frame.width() / 2 || area.height() < frame.height() / 4) return null
        val title = guard.confirmed(area.top) ?: return null
        area.offset(-frame.left, -frame.top)
        return MenuWindow(list, title, area, frame.width(), frame.height())
    }
}
