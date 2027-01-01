package ru.scrtrbot.app

import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.accessibility.AccessibilityNodeInfo as Node

internal data class CouponScreen(
    val window: Int,
    val cart: Boolean,
    val quantities: List<Int>,
    val query: String,
    val elements: List<ControlElement>,
    val positions: Map<String, Rect>
) {
    fun verifies(command: ControlCommand, after: CouponScreen): Boolean {
        if (window != after.window) return false
        return when (command.action) {
            "click" -> if (command.element == "show_cart") !cart && after.cart && after.quantities == quantities
                else !cart && !after.cart && after.quantities == quantities.mapIndexed { index, qty ->
                    if (command.element == "add_${index + 1}") qty + 1 else qty
                }
            "back" -> cart && !after.cart && after.quantities == quantities
            "input" -> !cart && !after.cart && after.quantities == quantities && after.query == command.text && query != after.query
            "scroll_up", "scroll_down" -> cart == after.cart && quantities == after.quantities && query == after.query &&
                positions.any { (id, before) ->
                    val next = after.positions[id] ?: return@any false
                    id.startsWith("coupon_") && if (command.action == "scroll_down")
                        next.top < before.top || next.bottom < before.bottom
                    else next.top > before.top || next.bottom > before.bottom
                }
            else -> false
        }
    }
}

internal class CouponWindow(private val root: Node) {
    private val nodes = mutableMapOf<String, Node>()

    private fun find(id: String): Node? {
        val full = "$DEMO:id/$id"
        val matches = root.findAccessibilityNodeInfosByViewId(full)
        if (matches.isEmpty()) return null
        val node = matches.single()
        require(node.refresh() && node.viewIdResourceName == full && node.windowId == root.windowId &&
            node.packageName == DEMO && !node.isPassword)
        nodes[id] = node
        return node
    }

    fun read(): CouponScreen? {
        if (!BuildConfig.CONTROL_LAB || root.packageName != DEMO) return null
        val catalog = find("catalog") != null
        if (catalog == (find("cart") != null)) return null
        val elements = mutableListOf<ControlElement>()
        val positions = mutableMapOf<String, Rect>()
        fun add(id: String, node: Node, label: String, vararg actions: String) {
            val rect = Rect().also { node.getBoundsInScreen(it) }
            positions[id] = rect
            if (node.isVisibleToUser && !rect.isEmpty && label.length in 1..120 &&
                (actions.isEmpty() || node.isEnabled)) {
                elements += ControlElement(id, label, actions.toList())
            }
        }
        val counter = find("count") ?: return null
        if (counter.className != "android.widget.TextView" || counter.isEditable) return null
        val label = counter.text?.toString() ?: return null
        val count = Regex("Корзина: ([0-9]{1,6})").matchEntire(label)?.groupValues?.get(1)?.toInt() ?: return null
        val description = counter.contentDescription?.toString() ?: return null
        val match = Regex("""Корзина: $count[.] №1: (\d{1,6}), №2: (\d{1,6}), №3: (\d{1,6}), №4: (\d{1,6})""")
            .matchEntire(description) ?: return null
        val quantities = match.groupValues.drop(1).map { it.toInt() }
        if (quantities.sum() != count) return null
        add("count", counter, description)
        var query = ""
        if (catalog) {
            val search = find("search") ?: return null
            if (search.className != "android.widget.EditText" || !search.isEditable ||
                search.inputType and (InputType.TYPE_MASK_CLASS or InputType.TYPE_MASK_VARIATION) != InputType.TYPE_CLASS_TEXT) return null
            if (Build.VERSION.SDK_INT < 26 || !search.isShowingHintText) query = search.text?.toString().orEmpty()
            if (query.isNotEmpty() && !ControlCommand.searchText.matches(query)) return null
            add("search", search, "Поиск", "input")
        }
        fun button(id: String, title: String) {
            val node = find(id) ?: return
            if (node.className == "android.widget.Button" && node.isClickable && !node.isEditable)
                add(id, node, title, "click")
        }
        for (i in 1..4) {
            val coupon = find("coupon_$i") ?: continue
            if (coupon.className != "android.widget.TextView" || coupon.isEditable) return null
            val description = coupon.text?.toString() ?: return null
            if (description.length !in 1..120) return null
            add("coupon_$i", coupon, description)
            if (catalog) button("add_$i", "Добавить купон $i")
        }
        if (catalog) button("show_cart", "Открыть корзину")
        find("list")
        if (elements.isEmpty()) return null
        return CouponScreen(root.windowId, !catalog, quantities, query, elements, positions)
    }

    fun perform(screen: CouponScreen, command: ControlCommand, back: () -> Boolean): Boolean {
        val id = command.element
        if (id != null && screen.elements.none { it.id == id && command.action in it.actions }) return false
        return when (command.action) {
            "click" -> nodes[id]?.performAction(Node.ACTION_CLICK) == true
            "input" -> screen.query != command.text && nodes[id]?.performAction(Node.ACTION_SET_TEXT, Bundle().apply {
                putCharSequence(Node.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, command.text)
            }) == true
            "scroll_down", "scroll_up" -> {
                val list = nodes["list"] ?: return false
                list.className == "android.widget.ScrollView" && list.isVisibleToUser && list.isScrollable &&
                    list.performAction(if (command.action == "scroll_down") Node.ACTION_SCROLL_FORWARD else Node.ACTION_SCROLL_BACKWARD)
            }
            "back" -> screen.cart && back()
            else -> false
        }
    }
}
