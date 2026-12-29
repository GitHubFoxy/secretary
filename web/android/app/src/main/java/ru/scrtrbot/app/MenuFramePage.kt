package ru.scrtrbot.app

import android.annotation.TargetApi
import android.graphics.Rect
import android.graphics.RectF
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo as Node
import java.security.MessageDigest

/** Only the list is eligible. The local fingerprint never leaves the phone. */
@TargetApi(34)
internal data class MenuFramePage(
    val list: Node, val area: Rect, val frame: Rect, val title: String,
    val glyphs: List<Rect>, val forward: Boolean, val fingerprint: List<Byte>
) {
    companion object {
        private val privateField = Regex("password|address|phone|account|payment|checkout|profile|secret|token|otp|billing|email|login|парол|секрет|вход|платёж|платеж|авторизац|почта|паспорт|кошел[её]к|бонус|пин.код|qr.код", RegexOption.IGNORE_CASE)

        // Android supplies text geometry. Never copy a whole TextView, including
        // its padding, drawables, whitespace or an unspecified background.
        private fun locations(node: Node, text: String, bounds: Rect): List<Rect>? {
            val key = Node.EXTRA_DATA_TEXT_CHARACTER_LOCATION_KEY
            val args = Bundle().apply {
                putInt(Node.EXTRA_DATA_TEXT_CHARACTER_LOCATION_ARG_START_INDEX, 0)
                putInt(Node.EXTRA_DATA_TEXT_CHARACTER_LOCATION_ARG_LENGTH, text.length)
            }
            if (!node.refreshWithExtraData(key, args) || node.text?.toString() != text ||
                node.isPassword || node.isAccessibilityDataSensitive) return null
            val boxes = node.extras.getParcelableArray(key) ?: return null
            if (boxes.size != text.length) return null
            val result = mutableListOf<Rect>()
            for (i in text.indices) {
                if (text[i].isWhitespace()) continue
                val box = boxes[i] as? RectF ?: return null
                val rect = Rect().also { box.round(it) }
                if (rect.isEmpty || rect.height() > 320 || !bounds.contains(rect) || rect.width() > rect.height() * 2) return null
                result.add(rect)
            }
            return result
        }

        fun read(root: Node, active: () -> Boolean): MenuFramePage? {
            val frame = Rect()
            root.window?.getBoundsInScreen(frame) ?: return null
            if (frame.isEmpty) return null
            val guard = MenuGuard(BuildConfig.CONTROL_LAB)
            val queue = ArrayDeque<Pair<Node, Boolean>>()
            val area = Rect()
            val glyphs = mutableListOf<Rect>()
            val excluded = mutableListOf<Rect>()
            val digest = MessageDigest.getInstance("SHA-256")
            queue.add(root to false)
            var list: Node? = null
            var count = 0
            while (queue.isNotEmpty()) {
                val (n, inList) = queue.removeFirst()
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
                    area.set(bounds)
                    list = n
                }
                val children = n.childCount
                if (children !in 0..(500 - count - queue.size)) return null
                if (n.isVisibleToUser && children == 0 && !bounds.isEmpty) {
                    val text = n.text?.toString().orEmpty()
                    if (inList && n.className == "android.widget.TextView" && n.isEnabled &&
                        !n.isClickable && !n.isLongClickable && !n.isCheckable &&
                        (n.contentDescription.isNullOrEmpty() || n.contentDescription.toString() == text) &&
                        pricedMenuRow(text)) {
                        val row = locations(n, text, bounds)
                        // A scroll can clip the first or last line. Mask the entire
                        // line, including its price. Never infer missing glyphs.
                        if (row == null || row.any { !area.contains(it) }) {
                            if (bounds.top > area.top && bounds.bottom < area.bottom) return null
                            excluded.add(bounds)
                        } else glyphs.addAll(row)
                        if (glyphs.size > 1600) return null
                    } else excluded.add(bounds)
                }
                for (i in 0 until children) queue.add((n.getChild(i) ?: return null) to (inList || n === list))
            }
            val target = list ?: return null
            val currentArea = Rect().also { target.getBoundsInScreen(it) }
            if (area != currentArea) return null
            if (!frame.contains(area) || area.width() < frame.width()/2 || area.height() < frame.height()/4) return null
            val title = guard.confirmed(area.top) ?: return null
            // Never encode unlabeled banners, arbitrary images or the list background.
            if (glyphs.isEmpty()) return null
            for (row in glyphs) {
                if (!area.contains(row) || row.height() > area.height()/3 ||
                    excluded.any { Rect.intersects(it, row) }) return null
            }
            glyphs.forEach { it.offset(-area.left, -area.top) }
            area.offset(-frame.left, -frame.top)
            return MenuFramePage(target, area, frame, title, glyphs,
                target.actionList.any { it.id == Node.ACTION_SCROLL_FORWARD }, digest.digest().toList())
        }
    }
}
