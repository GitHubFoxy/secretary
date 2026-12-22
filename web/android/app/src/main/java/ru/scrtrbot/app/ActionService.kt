package ru.scrtrbot.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.Intent
import android.graphics.Path
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent

class ActionService : AccessibilityService() {
    companion object {
        var current: ActionService? = null
            private set
    }

    private val handler = Handler(Looper.getMainLooper())
    private var pending: ((AccessibilityEvent?) -> Unit)? = null
    private var finish: ((String) -> Unit)? = null

    override fun onServiceConnected() { current = this }
    val disconnectListeners = mutableSetOf<() -> Unit>()

    private fun disconnect() {
        if (current === this) current = null
        onInterrupt()
        disconnectListeners.toList().forEach { it() }
        disconnectListeners.clear()
    }
    override fun onUnbind(intent: Intent): Boolean {
        disconnect()
        return super.onUnbind(intent)
    }
    override fun onDestroy() {
        disconnect()
        super.onDestroy()
    }
    override fun onInterrupt() { finish?.invoke("unverified") }
    override fun onAccessibilityEvent(event: AccessibilityEvent) { pending?.invoke(event) }

    private fun unlocked() = getSystemService(PowerManager::class.java).isInteractive &&
        !getSystemService(KeyguardManager::class.java).isKeyguardLocked

    fun execute(activity: MainActivity, pkg: String, action: String, reply: (String) -> Unit) {
        if (finish != null || !unlocked()) return reply("blocked")
        val open = action == "open"
        val up = when (action) {
            "swipe_up", "scroll_down" -> true
            "swipe_down", "scroll_up", "open" -> false
            else -> return reply("blocked")
        }
        fun done(status: String) {
            handler.removeCallbacksAndMessages(null)
            pending = null
            finish = null
            reply(status)
        }
        finish = ::done
        handler.postDelayed({
            if (open && unlocked() && rootInActiveWindow?.packageName == pkg) done("verified")
            else done("unverified")
        }, if (open) 8000L else 2800L)
        if (open) {
            val intent = packageManager.getLaunchIntentForPackage(pkg) ?: return done("blocked")
            pending = {
                if (unlocked() && rootInActiveWindow?.packageName == pkg) done("verified")
            }
            try {
                startActivity(intent)
                if (finish != null) handler.postDelayed({ pending?.invoke(null) }, 800)
            } catch (_: android.content.ActivityNotFoundException) { done("blocked") }
              catch (_: SecurityException) { done("blocked") }
            return
        }

        fun swipe() {
            val root = rootInActiveWindow
            if (!unlocked() || root?.packageName != pkg) return done("blocked")
            val bounds = Rect().also { root.getBoundsInScreen(it) }
            if (bounds.isEmpty) return done("blocked")
            val x = bounds.exactCenterX()
            val y = bounds.exactCenterY()
            val distance = bounds.height() * (if (action.startsWith("scroll")) 0.27f else 0.15f)
            val delta = if (up) distance else -distance
            val path = Path().apply { moveTo(x, y + delta); lineTo(x, y - delta) }
            val duration = if (action.startsWith("scroll")) 550L else 180L
            val gesture = GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0, duration)).build()
            val start = SystemClock.uptimeMillis()
            var completed = false
            var scrolled = false
            val check: (AccessibilityEvent?) -> Unit = { event ->
                if (event?.eventType == AccessibilityEvent.TYPE_VIEW_SCROLLED &&
                    event.eventTime >= start && event.packageName == pkg && event.windowId == root.windowId) scrolled = true
                if (completed && scrolled && unlocked() && rootInActiveWindow?.packageName == pkg) done("verified")
            }
            pending = check
            val callback = object : GestureResultCallback() {
                override fun onCompleted(gesture: GestureDescription) {
                    completed = true
                    if (pending === check) check(null)
                }
                override fun onCancelled(gesture: GestureDescription) {
                    if (pending === check) done("unverified")
                }
            }
            if (!dispatchGesture(gesture, callback, handler)) done("blocked")
        }
        // Return to the previous task, then re-check the actual window before touching it.
        if (MainActivity.resumed === activity && activity.moveTaskToBack(true)) {
            handler.postDelayed({ swipe() }, 500)
        } else swipe()
    }
}
