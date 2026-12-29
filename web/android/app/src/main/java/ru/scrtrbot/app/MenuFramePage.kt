package ru.scrtrbot.app

import android.annotation.TargetApi
import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo as Node
import java.security.MessageDigest

/** Only the list is eligible. The local fingerprint never leaves the phone. */
@TargetApi(34)
internal data class MenuFramePage(
    val list: Node, val area: Rect, val frame: Rect, val title: String,
    val forward: Boolean, val fingerprint: List<Byte>
) {
    companion object {
        private val privateField = Regex("password|address|phone|account|payment|checkout|profile|secret|token|otp|billing|email|login|парол|секрет|вход|платёж|платеж|авторизац|почта|паспорт|кошел[её]к|бонус|пин.код|qr.код", RegexOption.IGNORE_CASE)

        fun read(root: Node, active: () -> Boolean): MenuFramePage? {
            val frame = Rect()
            root.window?.getBoundsInScreen(frame) ?: return null
            if (frame.isEmpty) return null
            val guard = MenuGuard(BuildConfig.CONTROL_LAB)
            val queue = ArrayDeque<Node>()
            val digest = MessageDigest.getInstance("SHA-256")
            queue.add(root)
            var list: Node? = null
            var count = 0
            while (queue.isNotEmpty()) {
                val n = queue.removeFirst()
                if (++count > 500 || !active() || n.windowId != root.windowId || n.packageName != root.packageName ||
                    n.isPassword || n.isEditable || n.isAccessibilityDataSensitive || n.inputType != 0 ||
                    n.isContentInvalid || n.error != null || n.actionList.any { it.id == Node.ACTION_SET_TEXT }) return null
                val bounds = Rect()
                n.getBoundsInScreen(bounds)
                val heading = n.isVisibleToUser && !n.isClickable && !n.isLongClickable && !bounds.isEmpty &&
                    bounds.top >= frame.top && bounds.bottom <= frame.top + frame.height() / 4 &&
                    (n.isHeading || n.className == "android.widget.TextView")
                digest.update(bounds.flattenToString().toByteArray())
                for ((i, value) in listOf(n.text, n.contentDescription, n.hintText, n.stateDescription,
                    n.paneTitle, n.tooltipText, n.viewIdResourceName?.substringAfter(":id/")).withIndex()) {
                    val text = value?.toString().orEmpty()
                    if (text.length > 512 || privateField.containsMatchIn(text)) return null
                    guard.see(text, heading && i < 2, bounds.bottom)
                    digest.update(i.toByte())
                    digest.update(text.toByteArray())
                }
                if (n.isVisibleToUser && n.isScrollable) {
                    if (list != null || !n.isEnabled || n.actionList.none {
                        it.id == Node.ACTION_SCROLL_FORWARD || it.id == Node.ACTION_SCROLL_BACKWARD
                    }) return null
                    list = n
                }
                val children = n.childCount
                if (children !in 0..(500 - count - queue.size)) return null
                for (i in 0 until children) queue.add(n.getChild(i) ?: return null)
            }
            val target = list ?: return null
            val area = Rect()
            target.getBoundsInScreen(area)
            if (!frame.contains(area) || area.width() < frame.width()/2 || area.height() < frame.height()/4) return null
            val title = guard.confirmed(area.top) ?: return null
            area.offset(-frame.left, -frame.top)
            return MenuFramePage(target, area, frame, title,
                target.actionList.any { it.id == Node.ACTION_SCROLL_FORWARD }, digest.digest().toList())
        }
    }
}
