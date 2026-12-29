package ru.scrtrbot.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.view.Gravity
import android.view.WindowManager
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo as Window
import android.widget.Button
import java.util.UUID

class ActionService : AccessibilityService() {
    companion object {
        var current: ActionService? = null
            private set
    }

    private val handler = Handler(Looper.getMainLooper())
    private var pending: ((AccessibilityEvent) -> Unit)? = null
    private var finish: ((String) -> Unit)? = null
    private var revoke: (() -> Unit)? = null
    private var stop: Button? = null
    private var snapshot: Pair<String, CouponScreen>? = null
    private var windowVersion = 0L
    private val screenOff = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = onInterrupt()
    }

    override fun onServiceConnected() {
        current?.onInterrupt()
        current = this
        serviceInfo = serviceInfo.apply { eventTypes = 0 }
    }

    fun unlocked(): Boolean {
        val lock = getSystemService(KeyguardManager::class.java)
        return current === this && getSystemService(PowerManager::class.java).isInteractive &&
            !lock.isKeyguardLocked && !lock.isDeviceLocked &&
            getSystemService(AccessibilityManager::class.java)
                .getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK)
                .any { it.resolveInfo.serviceInfo.packageName == packageName &&
                    it.resolveInfo.serviceInfo.name == ActionService::class.java.name }
    }

    fun beginConsent(disconnected: () -> Unit): Boolean {
        if (revoke != null || !unlocked()) return false
        registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF))
        revoke = disconnected
        return true
    }

    fun showStop(): Boolean {
        if (!unlocked() || revoke == null) return false
        val button = Button(this).apply {
            text = "Secretary · СТОП"
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.rgb(160, 12, 24))
            setOnClickListener { onInterrupt() }
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT
        ).apply { gravity = Gravity.TOP or Gravity.END }
        try {
            getSystemService(WindowManager::class.java).addView(button, params)
        } catch (_: WindowManager.BadTokenException) { return false }
          catch (_: SecurityException) { return false }
        stop = button
        serviceInfo = serviceInfo.apply { eventTypes = AccessibilityEvent.TYPE_WINDOWS_CHANGED }
        return true
    }

    fun stopControl() {
        revoke = null
        snapshot = null
        finish?.invoke("unverified")
        unregisterReceiver(screenOff)
        stop?.let { getSystemService(WindowManager::class.java).removeViewImmediate(it) }
        stop = null
        if (current === this) serviceInfo = serviceInfo.apply { eventTypes = 0 }
    }

    private fun disconnect() {
        if (current === this) current = null
        onInterrupt()
    }
    override fun onUnbind(intent: Intent): Boolean {
        disconnect()
        return super.onUnbind(intent)
    }
    override fun onDestroy() {
        disconnect()
        super.onDestroy()
    }
    override fun onInterrupt() { revoke?.invoke() }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        if (revoke == null) return
        if (!unlocked()) return onInterrupt()
        if (event.eventType == AccessibilityEvent.TYPE_WINDOWS_CHANGED &&
            (Build.VERSION.SDK_INT < 28 || event.windowChanges and
                (AccessibilityEvent.WINDOWS_CHANGE_ACTIVE or AccessibilityEvent.WINDOWS_CHANGE_FOCUSED or
                    AccessibilityEvent.WINDOWS_CHANGE_REMOVED) != 0)) {
            snapshot = null
            windowVersion++
        }
        guarded { pending?.invoke(event) }
    }

    private fun root(pkg: String? = null): AccessibilityNodeInfo? {
        val window = windows.singleOrNull { it.type == Window.TYPE_APPLICATION } ?: return null
        if (!window.isActive || !window.isFocused) return null
        val root = rootInActiveWindow ?: return null
        return root.takeIf { it.windowId == window.id && it.refresh() && (pkg == null || it.packageName == pkg) }
    }

    internal fun execute(
        activity: MainActivity, pkg: String, command: ControlCommand, expires: Long,
        authorized: () -> Boolean, canLeave: (String) -> Boolean,
        reply: (String, String?, List<ControlElement>) -> Unit
    ) {
        fun valid() = unlocked() && stop?.isShown == true && authorized() && System.currentTimeMillis() < expires
        if (finish != null || !valid()) return reply("blocked", null, emptyList())
        val previous = snapshot
        snapshot = null
        val version = windowVersion
        fun done(status: String, screen: CouponScreen? = null) {
            handler.removeCallbacksAndMessages(null)
            pending = null
            finish = null
            if (current === this && stop != null && serviceInfo.eventTypes != AccessibilityEvent.TYPE_WINDOWS_CHANGED)
                serviceInfo = serviceInfo.apply { eventTypes = AccessibilityEvent.TYPE_WINDOWS_CHANGED }
            if (screen != null) snapshot = UUID.randomUUID().toString() to screen
            reply(status, snapshot?.first, screen?.elements.orEmpty())
        }
        finish = { done(it) }
        handler.postDelayed({ done("unverified") }, (expires - System.currentTimeMillis()).coerceIn(1, 4500))

        // Only observations are polled. Never resubmit an action, even after an uncertain result.
        fun observe(before: CouponScreen? = null) {
            if (!valid() || before != null && version != windowVersion) return done("unverified")
            val root = root(pkg)
            if (before != null && root?.windowId != before.window) return done("unverified")
            if (root != null) {
                if (pkg != DEMO) return done("verified")
                val screen = CouponWindow(root).read()
                if (screen != null && (before == null || before.verifies(command, screen)) && valid())
                    return done("verified", screen)
            }
            handler.postDelayed({ guarded { observe(before) } }, 120)
        }

        fun swipe() {
            if (!valid()) return done("blocked")
            val root = root(pkg) ?: return done("blocked")
            val bounds = Rect().also { root.getBoundsInScreen(it) }
            if (bounds.isEmpty) return done("blocked")
            val gesture = gesture(bounds, command.action)
            val start = SystemClock.uptimeMillis()
            val initial = windowVersion
            var completed = false
            var scrolled = false
            fun check() {
                if (initial != windowVersion || !valid()) done("unverified")
                else if (completed && scrolled && root(pkg)?.windowId == root.windowId) done("verified")
            }
            val listener: (AccessibilityEvent) -> Unit = { event ->
                if (event.eventType == AccessibilityEvent.TYPE_VIEW_SCROLLED && event.eventTime >= start &&
                    event.packageName == pkg && event.windowId == root.windowId) scrolled = true
                check()
            }
            pending = listener
            serviceInfo = serviceInfo.apply { eventTypes = eventTypes or AccessibilityEvent.TYPE_VIEW_SCROLLED }
            val callback = object : GestureResultCallback() {
                override fun onCompleted(gesture: GestureDescription) {
                    completed = true
                    if (pending === listener) guarded { check() }
                }
                override fun onCancelled(gesture: GestureDescription) {
                    if (pending === listener) done("unverified")
                }
            }
            if (!valid() || root(pkg)?.windowId != root.windowId || !dispatchGesture(gesture, callback, handler))
                done("blocked")
        }

        guarded {
            when {
                command.action == "open" -> {
                    val source = root()?.packageName?.toString() ?: return@guarded done("blocked")
                    if (!canLeave(source)) return@guarded done("blocked")
                    val intent = packageManager.getLaunchIntentForPackage(pkg)
                    if (intent?.component?.packageName != pkg || !valid()) return@guarded done("blocked")
                    if (root(source) == null) return@guarded done("blocked")
                    startActivity(intent)
                    handler.postDelayed({ guarded { observe() } }, 250)
                }
                pkg != DEMO -> {
                    if (MainActivity.resumed === activity && activity.moveTaskToBack(true))
                        handler.postDelayed({ guarded { swipe() } }, 500)
                    else swipe()
                }
                else -> {
                    if (command.action != "inspect" && (previous == null || previous.first != command.screen))
                        return@guarded done("blocked")
                    val root = root(pkg) ?: return@guarded done("blocked")
                    val window = CouponWindow(root)
                    val screen = window.read() ?: return@guarded done("blocked")
                    if (root(pkg)?.windowId != screen.window || !valid()) return@guarded done("blocked")
                    if (command.action == "inspect") return@guarded done("verified", screen)
                    if (screen != previous?.second) return@guarded done("blocked")
                    if (!window.perform(screen, command) { performGlobalAction(GLOBAL_ACTION_BACK) })
                        return@guarded done("blocked")
                    handler.postDelayed({ guarded { observe(screen) } }, 150)
                }
            }
        }
    }

    private fun guarded(action: () -> Unit) {
        try {
            action()
        } catch (_: RuntimeException) {
            // Accessibility nodes can disappear while Android is servicing a request.
            finish?.invoke("unverified")
        }
    }

    private fun gesture(bounds: Rect, action: String): GestureDescription {
        val x = bounds.exactCenterX()
        val y = bounds.exactCenterY()
        val scroll = action.startsWith("scroll")
        val distance = bounds.height() * (if (scroll) 0.27f else 0.15f)
        val delta = if (action == "swipe_up" || action == "scroll_down") distance else -distance
        val path = Path().apply { moveTo(x, y + delta); lineTo(x, y - delta) }
        return GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, if (scroll) 550L else 180L)).build()
    }
}
