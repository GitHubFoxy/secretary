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
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class ActionService : AccessibilityService() {
    companion object {
        var current: ActionService? = null
            private set
    }

    private val reader = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private var pending: ((AccessibilityEvent) -> Unit)? = null
    private var finish: ((String) -> Unit)? = null
    private var revoke: (() -> Unit)? = null
    private var stop: Button? = null
    private data class Snapshot(
        val pkg: String, val window: Int, val elements: List<ControlElement>,
        val catalog: PublicScreen? = null, val demo: CouponScreen? = null
    ) {
        fun verifies(command: ControlCommand, after: Snapshot): Boolean {
            if (pkg != after.pkg || window != after.window) return false
            return when {
                catalog != null && after.catalog != null -> catalog.verifies(command, after.catalog)
                demo != null && after.demo != null -> demo.verifies(command, after.demo)
                else -> false
            }
        }
    }

    private var snapshot: Pair<String, Snapshot>? = null
    @Volatile private var windowVersion = 0L
    private val screenOff = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = onInterrupt()
    }

    override fun onServiceConnected() {
        current?.onInterrupt()
        current = this
        serviceInfo = serviceInfo.apply { eventTypes = 0 }
    }

    fun locked(): Boolean {
        val lock = getSystemService(KeyguardManager::class.java)
        return !getSystemService(PowerManager::class.java).isInteractive ||
            lock.isKeyguardLocked || lock.isDeviceLocked
    }

    fun unlocked(): Boolean {
        return current === this && !locked() &&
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

    private var ownerStop: (() -> Boolean)? = null

    internal fun stopByOwner(): Boolean = ownerStop?.invoke() ?: run {
        onInterrupt()
        PhoneTrustStore(noBackupFilesDir).forget()
    }

    fun showStop(label: String = "Secretary", onStop: (() -> Boolean)? = null): Boolean {
        if (!unlocked() || revoke == null) return false
        val button = Button(this).apply {
            text = "$label · СТОП"
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.rgb(160, 12, 24))
            setOnClickListener { stopByOwner() }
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
        ownerStop = onStop
        stop = button
        serviceInfo = serviceInfo.apply { eventTypes = AccessibilityEvent.TYPE_WINDOWS_CHANGED }
        return true
    }

    internal var frameWindowChange: ((Int, Int) -> Unit)? = null
    internal var menuWindowCheck: (() -> Unit)? = null
    internal fun stopVisible() = stop?.isShown == true

    internal fun changeTrustTurn(): Boolean {
        snapshot = null
        val interrupt = finish ?: return true
        // An in-flight action may already have reached Android. Do not start another concurrently.
        interrupt("unverified")
        return false
    }

    fun stopControl() {
        ownerStop = null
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
        reader.shutdownNow()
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
            frameWindowChange?.invoke(event.windowId, event.windowChanges)
            menuWindowCheck?.invoke()
        }
        guarded { pending?.invoke(event) }
    }

    private fun root(pkg: String? = null, reject: (String) -> Unit = {}): AccessibilityNodeInfo? {
        fun refused(code: String): AccessibilityNodeInfo? {
            reject(code)
            return null
        }
        val window = windows.singleOrNull { it.type == Window.TYPE_APPLICATION } ?: return refused("unsupported_window")
        if (!window.isActive || !window.isFocused) return refused("not_foreground")
        val root = rootInActiveWindow ?: return refused("no_root")
        if (root.windowId != window.id || !root.refresh()) return refused("window_changed")
        if (pkg != null && root.packageName != pkg) return refused("wrong_package")
        return root
    }

    internal fun execute(
        activity: MainActivity, pkg: String, command: ControlCommand, expires: Long, app: SelectedApp?,
        authorized: () -> Boolean, turnActive: () -> Boolean, route: (String) -> OpenRoute,
        reply: (String, String?, List<ControlElement>, String?) -> Unit
    ) {
        val deadline = ActionDeadline(expires, System.currentTimeMillis(), SystemClock.elapsedRealtime())
        fun inTime() = deadline.live(System.currentTimeMillis(), SystemClock.elapsedRealtime())
        fun valid() = unlocked() && stop?.isShown == true && authorized() && inTime() && turnActive()
        if (finish != null || !valid()) return reply("blocked", null, emptyList(), if (inTime()) "authorization" else "expired")
        val previous = snapshot
        snapshot = null
        val version = windowVersion
        val cancelled = AtomicBoolean()
        fun done(status: String, screen: Snapshot? = null, reason: String? = null) {
            if (cancelled.getAndSet(true)) return
            handler.removeCallbacksAndMessages(null)
            pending = null
            finish = null
            if (current === this && stop != null && serviceInfo.eventTypes != AccessibilityEvent.TYPE_WINDOWS_CHANGED)
                serviceInfo = serviceInfo.apply { eventTypes = AccessibilityEvent.TYPE_WINDOWS_CHANGED }
            if (!inTime()) return reply("unverified", null, emptyList(), "expired")
            if (!turnActive()) return reply("unverified", null, emptyList(), "authorization")
            if (screen != null) snapshot = UUID.randomUUID().toString() to screen
            val cause = when {
                status == "verified" -> null
                reason != null -> reason
                version != windowVersion -> "window_changed"
                status == "blocked" -> "authorization"
                else -> "unverified"
            }
            reply(status, snapshot?.first, screen?.elements.orEmpty(), cause)
        }
        finish = { done(it) }
        handler.postDelayed({ done("unverified", reason = "expired") }, deadline.timeout)

        // A slow accessibility provider must never queue STOP behind a tree traversal.
        fun read(consume: (Snapshot?, PublicWindow?, CouponWindow?) -> Unit): Unit {
            fun live() = !cancelled.get() && inTime() && turnActive()
            reader.execute {
                if (!live()) return@execute
                try {
                    var rootFailure = "window_changed"
                    val root = root(pkg) { rootFailure = it }
                    val catalog = if (root != null && app != null) PublicWindow(root, pkg, ::live) else null
                    val demo = if (root != null && pkg == DEMO) CouponWindow(root) else null
                    val screen = when {
                        root == null -> null
                        catalog != null -> catalog.read()?.let { Snapshot(pkg, it.window, it.elements, catalog = it) }
                            ?: if (command.action == "open") Snapshot(pkg, root.windowId, emptyList()) else null
                        demo != null -> demo.read()?.let { Snapshot(pkg, it.window, it.elements, demo = it) }
                        else -> Snapshot(pkg, root.windowId, emptyList())
                    }
                    if (!live()) return@execute
                    val current = screen?.takeIf { root(pkg)?.windowId == it.window }
                    handler.post {
                        if (cancelled.get()) return@post
                        guarded {
                            if (command.action == "inspect" && app != null && current == null) {
                                val reason = when {
                                    !inTime() -> "expired"
                                    !valid() -> "authorization"
                                    version != windowVersion || screen != null -> "window_changed"
                                    root == null -> rootFailure
                                    else -> catalog?.reason ?: "unsupported_layout"
                                }
                                if (deadline.canSettle(command.action, reason, SystemClock.elapsedRealtime())) {
                                    handler.postDelayed({ guarded retry@{
                                        if (cancelled.get()) return@retry
                                        if (!valid() || version != windowVersion) done("blocked")
                                        else read(consume)
                                    } }, 150)
                                } else done("blocked", reason = reason)
                            } else consume(current, catalog, demo)
                        }
                    }
                } catch (_: RuntimeException) {
                    handler.post { done("unverified") }
                }
            }
        }

        // Only observations are polled. Never resubmit an action, even after an uncertain result.
        fun observe(before: Snapshot? = null) {
            if (!valid() || before != null && version != windowVersion) return done("unverified")
            val started = windowVersion
            read { screen, _, _ ->
                if (!valid() || before != null && version != windowVersion) return@read done("unverified")
                if (screen != null && started == windowVersion && (before == null || before.verifies(command, screen)))
                    return@read done("verified", if (app != null || pkg == DEMO) screen else null)
                handler.postDelayed({ guarded { observe(before) } }, 120)
            }
        }

        // An open on the foreground target is read-only. The empty fallback used
        // after startActivity is never proof of a public catalog.
        fun checkCatalog(window: Int, first: PublicScreen? = null) {
            read { screen, reader, _ ->
                val catalog = screen?.catalog
                when {
                    !valid() -> done("blocked")
                    version != windowVersion || screen == null || screen.window != window ->
                        done("blocked", reason = "window_changed")
                    catalog == null -> done("blocked", reason = reader?.reason ?: "unsupported_layout")
                    !catalog.isActiveCatalog(pkg, window) -> done("blocked", reason = "unknown_screen")
                    first == null -> checkCatalog(window, catalog)
                    first != catalog -> done("blocked", reason = "screen_changed")
                    else -> done("verified", screen)
                }
            }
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
            if (!valid() || root(pkg)?.windowId != root.windowId || !valid() || !dispatchGesture(gesture, callback, handler))
                done("blocked")
        }

        guarded {
            when {
                command.action == "open" -> {
                    val foreground = root() ?: return@guarded done("blocked", reason = "unsupported_window")
                    val source = foreground.packageName?.toString() ?: return@guarded done("blocked")
                    when (route(source)) {
                        OpenRoute.CHECK -> return@guarded checkCatalog(foreground.windowId)
                        OpenRoute.BLOCK -> return@guarded done("blocked", reason = "wrong_package")
                        OpenRoute.LAUNCH -> Unit
                    }
                    val intent = packageManager.getLaunchIntentForPackage(pkg)
                    if (intent?.component?.packageName != pkg || app != null && intent.component != app.component || !valid()) return@guarded done("blocked")
                    if (root(source)?.windowId != foreground.windowId || version != windowVersion)
                        return@guarded done("blocked", reason = "window_changed")
                    if (!valid()) return@guarded done("blocked")
                    startActivity(intent)
                    handler.postDelayed({ guarded { observe() } }, 250)
                }
                pkg != DEMO && app == null -> {
                    if (MainActivity.resumed === activity && activity.moveTaskToBack(true))
                        handler.postDelayed({ guarded { swipe() } }, 500)
                    else swipe()
                }
                else -> {
                    if (command.action != "inspect" && (previous == null || previous.first != command.screen))
                        return@guarded done("blocked", reason = "screen_changed")
                    read { screen, catalog, demo ->
                        if (!valid() || version != windowVersion) return@read done("blocked")
                        if (screen == null) return@read done("blocked", reason = catalog?.reason ?: "window_changed")
                        if (command.action == "inspect") return@read done("verified", screen)
                        if (screen != previous?.second) return@read done("blocked", reason = "screen_changed")
                        if (screen.catalog != null && catalog != null && app != null) {
                            val host = HostAddress.get(activity) ?: return@read done("blocked")
                            reader.execute {
                                val result = try {
                                    catalog.perform(screen.catalog, command) {
                                        !cancelled.get() && root(pkg)?.windowId == screen.window &&
                                            SelectedApp.resolve(activity, pkg) == app && unlocked() &&
                                            HostAddress.get(activity) == host && version == windowVersion &&
                                            inTime() && !cancelled.get() && turnActive()
                                    }
                                } catch (_: RuntimeException) { null }
                                handler.post {
                                    if (!cancelled.get()) guarded {
                                        when (result) {
                                            true -> observe(screen)
                                            false -> done("blocked", reason = when {
                                                version != windowVersion -> "window_changed"
                                                !valid() -> "authorization"
                                                else -> "screen_changed"
                                            })
                                            null -> done("unverified")
                                        }
                                    }
                                }
                            }
                            return@read
                        }
                        if (screen.demo == null || demo == null || !demo.perform(screen.demo, command) {
                                performGlobalAction(GLOBAL_ACTION_BACK)
                            }) return@read done("blocked")
                        handler.postDelayed({ guarded { observe(screen) } }, 150)
                    }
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
