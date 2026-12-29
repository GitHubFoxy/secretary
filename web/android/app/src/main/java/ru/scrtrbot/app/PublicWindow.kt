package ru.scrtrbot.app

import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.accessibility.AccessibilityNodeInfo as Node
import java.util.concurrent.atomic.AtomicReference

private val topics = mapOf(
    "Справка" to "help", "Правила" to "rules", "Инструкция" to "guide", "Подробнее" to "details",
    "Описание" to "description", "О приложении" to "about", "Частые вопросы" to "faq"
)
private val sections = topics + mapOf(
    "Меню" to "menu", "Каталог" to "catalog", "Купоны" to "coupons", "Поиск" to "search",
    "Все купоны" to "coupons", "Каталог товаров" to "catalog", "Результаты поиска" to "search"
)
private val categories = setOf("новинки", "популярное", "акции", "комбо", "бакеты", "бургеры",
    "роллы", "курица", "закуски", "соусы", "напитки", "десерты", "гарниры", "острое")
private val products = setOf(
    "крылья", "острые крылья", "крылышки", "острые крылышки", "крылья острые", "куриные крылья",
    "стрипсы", "острые стрипсы", "стрипсы острые", "оригинальные стрипсы", "ножки", "острые ножки",
    "наггетсы", "куриные наггетсы", "курица", "куриное филе", "булочка", "сыр", "салат", "томаты",
    "бургер", "острый бургер", "классический бургер", "чизбургер", "чизбургер де люкс", "шефбургер",
    "острый шефбургер", "шефбургер острый", "шефбургер оригинальный", "твистер", "острый твистер",
    "твистер оригинальный", "твистер острый", "айтвистер", "боксмастер", "острый боксмастер",
    "баскет", "бакет", "баскет дуэт", "комбо", "ролл", "картофель фри", "картофель по-деревенски",
    "картофель фри малый", "картофель фри стандартный", "картофель фри большой", "фри",
    "соус", "сырный соус", "соус сырный", "чесночный соус", "соус барбекю", "кетчуп",
    "напиток", "кола", "вода", "кофе", "чай", "мороженое"
)
private val serving = Regex("""(?:([1-9][0-9]?) шт\.? )?([А-Яа-яЁё -]+?)(?: ([1-9][0-9]?) шт\.?)?""")
private val countedProducts = setOf("крыльев", "острых крыльев", "стрипсов", "острых стрипсов", "наггетсов")
private val price = Regex("""[1-9][0-9]{0,3}[  ]?₽""")
private val searchHints = setOf("Поиск", "Поиск по справке", "Поиск по меню", "Поиск по каталогу", "Найти в меню", "Поиск товаров")
private val searchTerms = products + categories + topics.keys.map { it.lowercase() } + setOf("купоны", "купон", "острые", "острый", "сырный",
    "острые крылья с сырным соусом", "острые стрипсы с сырным соусом", "острые купоны", "без наггетсов")

private fun isQuery(text: String) = text.length in 1..40 && '-' !in text && text.lowercase() in searchTerms

private fun isProduct(label: String): Boolean {
    val parts = label.removePrefix("Состав: ").split(" · ")
    if (parts.size > 2 || parts.size == 2 && !price.matches(parts[1])) return false
    return parts.first().split(", ", " + ").all {
        val (before, name, after) = serving.matchEntire(it)?.destructured ?: return false
        val product = name.lowercase()
        (before.isEmpty() || after.isEmpty()) &&
            (product in products || before.isNotEmpty() && product in countedProducts)
    }
}

// Local only. Keep structure, identity, geometry and semantics in snapshot equality.
internal data class PublicNode(
    val type: String, val text: String = "", val description: String = "", val hint: String = "",
    val resource: String? = null, val identity: String? = null, val parent: Int = -1,
    val left: Int = 0, val top: Int = 0, val right: Int = 1, val bottom: Int = 1,
    val actions: Set<String> = emptySet(), val selected: Boolean = false, val focused: Boolean = false
) {
    val label get() = text.ifEmpty { description }
}

@ConsistentCopyVisibility
internal data class PublicScreen private constructor(
    val window: Int, private val pkg: String, private val nodes: List<PublicNode>,
    private val section: String, private val targets: Map<String, Int>, val elements: List<ControlElement>
) {
    companion object {
        fun parse(window: Int, pkg: String, nodes: List<PublicNode>): PublicScreen? {
            var section: String? = null
            val targets = mutableMapOf<String, Int>()
            val elements = mutableListOf<ControlElement>()
            var items = 0
            var priceParent: Int? = null
            for ((i, node) in nodes.withIndex()) {
                val label = node.label
                val followsProduct = priceParent == node.parent
                if (label.isNotEmpty() || node.actions.isNotEmpty()) priceParent = null
                if (node.type in containers && (label.isNotEmpty() || node.actions.isNotEmpty())) return null
                if (node.parent !in -1 until i || label.length > 120 || node.resource?.substringAfter(":id/")?.contains(unsafeId) == true) return null
                if ("input" in node.actions) {
                    if (!isSearch(node.resource, pkg) ||
                        node.hint !in searchHints || node.description.isNotEmpty() && node.description !in searchHints ||
                        node.text.isNotEmpty() && !isQuery(node.text)) return null
                    if (targets.put("search", i) != null) return null
                    elements += ControlElement("search", "Поиск", listOf("input"))
                    continue
                }
                if (node.hint.isNotEmpty() || node.description.isNotEmpty() && node.description != label) return null
                val destination = sections[label]
                when {
                    "click" in node.actions -> {
                        val id = destination ?: if (label == "Назад") "back" else return null
                        if (targets.put(id, i) != null) return null
                        elements += ControlElement(id, label, if (id == "back") emptyList() else listOf("click"))
                    }
                    node.actions.isNotEmpty() -> {
                        if (label.isNotEmpty() || targets.put("list", i) != null) return null
                        elements += ControlElement("list", "Список", emptyList())
                    }
                    destination != null -> {
                        if (section != null || node.type != "android.widget.TextView") return null
                        section = destination
                        elements += ControlElement("title", label, emptyList())
                    }
                    label.isNotEmpty() -> {
                        when {
                            price.matches(label) -> if (!followsProduct) return null
                            isProduct(label) -> if (" · " !in label) priceParent = node.parent
                            label.lowercase() !in categories && label != "Состав" -> return null
                        }
                        elements += ControlElement("item_${++items}", label.replace('\u00a0', ' '), emptyList())
                    }
                }
            }
            if (section == null || elements.size > 32) return null
            return PublicScreen(window, pkg, nodes.toList(), section, targets, elements)
        }
    }

    fun nodeAt(index: Int) = nodes[index]

    private fun query() = targets["search"]?.let { nodes[it] }?.takeIf { "input" in it.actions }?.text

    fun target(command: ControlCommand): Int? {
        if (command.screen.isNullOrBlank() || command.action != "input" && command.text != null) return null
        val id = when (command.action) {
            "click" -> command.element?.takeIf { it in sections.values && it != section }
            "input" -> command.element?.takeIf {
                it == "search" && command.text != null && isQuery(command.text) && command.text != query()
            }
            "back" -> if (command.element == null && section != "menu") "back" else null
            "scroll_down", "scroll_up" -> if (command.element == null) "list" else null
            else -> null
        } ?: return null
        val index = targets[id] ?: return null
        if (id == "list" && rows(index).values.none { it.size == 1 }) return null
        val action = if (command.action == "back") "click" else command.action
        return index.takeIf { action in nodes[index].actions }
    }

    private fun rows(list: Int) = nodes.filter { node ->
        var parent = node.parent
        while (parent > list) parent = nodes[parent].parent
        parent == list && when {
            "click" in node.actions -> node.label in topics
            else -> node.text.isNotEmpty() && node.actions.isEmpty() && isProduct(node.text)
        }
    }.groupBy { it.label }

    fun verifies(command: ControlCommand, after: PublicScreen): Boolean {
        if (pkg != after.pkg || window != after.window) return false
        val index = target(command) ?: return false
        return when (command.action) {
            "click" -> after.section == command.element
            "back" -> after.section != section && if (section in topics.values)
                section in after.targets
            else after.section in setOf("menu", "catalog")
            "input" -> {
                val field = after.nodes[after.targets["search"] ?: return false]
                section == after.section && after.query() == command.text &&
                    nodes[index].resource == field.resource && nodes[index].identity == field.identity
            }
            "scroll_down", "scroll_up" -> {
                val next = after.targets["list"] ?: return false
                val list = nodes[index]
                val other = after.nodes[next]
                if (section != after.section || query() != after.query() ||
                    list.copy(actions = other.actions) != other) return false
                val moved = after.rows(next)
                rows(index).any { (label, matches) ->
                    val before = matches.singleOrNull() ?: return@any false
                    val row = moved[label]?.singleOrNull() ?: return@any false
                    before.type == row.type && before.identity == row.identity && before.resource == row.resource &&
                        before.left == row.left && before.right == row.right &&
                        if (command.action == "scroll_down") row.top < before.top && row.bottom < before.bottom
                        else row.top > before.top && row.bottom > before.bottom
                }
            }
            else -> false
        }
    }
}

private val searchIds = setOf("search", "search_input", "search_field", "search_src_text", "search_query")
private fun isSearch(resource: String?, pkg: String) =
    resource != null && resource.startsWith("$pkg:id/") && resource.substringAfter(":id/") in searchIds

private val unsafeId = Regex("pass|pin|otp|secret|auth|login|account|profile|address|phone|email|card|pay|buy|purchase|order|cart|basket|billing|transfer|accept|approve|subscribe|register|sign_in|checkout|confirm|permission|settings|install|grant|unlock|consent|privacy|security|share|allow|delete|send|submit|token|code|credential|personal|balance|wallet|form", RegexOption.IGNORE_CASE)
private val containers = setOf("android.view.View", "android.view.ViewGroup", "android.widget.FrameLayout",
    "android.widget.LinearLayout", "android.widget.RelativeLayout", "android.widget.ImageView",
    "android.widget.Space", "android.widget.Toolbar", "android.widget.SearchView", "androidx.appcompat.widget.Toolbar",
    "androidx.appcompat.widget.SearchView", "androidx.coordinatorlayout.widget.CoordinatorLayout",
    "com.android.internal.policy.DecorView", "androidx.constraintlayout.widget.ConstraintLayout")
private val lists = setOf("android.widget.ScrollView", "android.widget.ListView", "androidx.recyclerview.widget.RecyclerView")

internal class PublicWindow(
    private val root: Node, private val pkg: String, private val active: () -> Boolean = { true }
) {
    private val snapshot = AtomicReference<Pair<PublicScreen, List<Node>>?>()

    private fun describe(node: Node, parent: Int, window: Int): PublicNode? {
        if (!active() || !node.refresh() || node.windowId != window ||
            node.packageName?.toString() != pkg ||
            node.isPassword || node.isCheckable || node.isContentInvalid || node.error != null ||
            node.canOpenPopup() || node.rangeInfo != null || node.isContextClickable ||
            Build.VERSION.SDK_INT >= 34 && (node.isAccessibilityDataSensitive || node.containerTitle != null) ||
            Build.VERSION.SDK_INT >= 36 && node.supplementalDescription != null ||
            Build.VERSION.SDK_INT >= 30 && node.stateDescription != null ||
            Build.VERSION.SDK_INT >= 28 && (node.paneTitle != null || node.tooltipText != null)) return null
        val rect = Rect().also { node.getBoundsInScreen(it) }
        if (node.childCount !in 0..160) return null
        val type = node.className?.toString() ?: return null
        val actions = mutableSetOf<String>()
        val available = node.actionList
        if (available.any { !it.label.isNullOrEmpty() || it.id >= 0x02000000 }) return null
        fun supports(action: Node.AccessibilityAction) = action in available
        val hint = if (Build.VERSION.SDK_INT >= 26) node.hintText?.toString().orEmpty() else ""
        when {
            node.isEditable -> {
                if (node.childCount != 0 || type != "android.widget.EditText" || hint !in searchHints ||
                    node.inputType and (InputType.TYPE_MASK_CLASS or InputType.TYPE_MASK_VARIATION) != InputType.TYPE_CLASS_TEXT ||
                    !supports(Node.AccessibilityAction.ACTION_SET_TEXT)) return null
                actions += "input"
            }
            node.isLongClickable || node.inputType != 0 || supports(Node.AccessibilityAction.ACTION_SET_TEXT) -> return null
            node.isClickable -> {
                if (node.childCount != 0 || type !in setOf("android.widget.Button", "android.widget.ImageButton", "android.widget.TextView") ||
                    !supports(Node.AccessibilityAction.ACTION_CLICK)) return null
                actions += "click"
            }
            node.isScrollable -> {
                if (type !in lists) return null
                if (supports(Node.AccessibilityAction.ACTION_SCROLL_FORWARD)) actions += "scroll_down"
                if (supports(Node.AccessibilityAction.ACTION_SCROLL_BACKWARD)) actions += "scroll_up"
                if (actions.isEmpty()) return null
            }
            type != "android.widget.TextView" && type !in containers -> return null
        }
        if (node.isEditable && !isSearch(node.viewIdResourceName, pkg)) return null
        val text = node.text?.toString().orEmpty()
        val description = node.contentDescription?.toString().orEmpty()
        val decoration = type in containers && text.isEmpty() && description.isEmpty() &&
            hint.isEmpty() && !node.isFocusable && !node.isClickable && !node.isScrollable &&
            !supports(Node.AccessibilityAction.ACTION_CLICK) && !supports(Node.AccessibilityAction.ACTION_LONG_CLICK)
        if (type in containers && !decoration && node.childCount == 0) return null
        if ((!node.isVisibleToUser || !node.isEnabled || rect.isEmpty) &&
            !(decoration && node.childCount == 0)) return null
        val showingHint = Build.VERSION.SDK_INT >= 26 && node.isShowingHintText
        if (showingHint && (!node.isEditable || text != hint)) return null
        return PublicNode(type, if (showingHint) "" else text, description, hint, node.viewIdResourceName,
            if (Build.VERSION.SDK_INT >= 33) node.uniqueId else null, parent,
            rect.left, rect.top, rect.right, rect.bottom, actions, node.isSelected, node.isFocused)
    }

    fun read(): PublicScreen? {
        snapshot.set(null)
        val live = mutableListOf<Node>()
        val nodes = mutableListOf<PublicNode>()
        val window = root.windowId
        fun visit(node: Node, parent: Int, depth: Int): Boolean {
            if (depth > 20 || nodes.size >= 160) return false
            val index = nodes.size
            nodes += describe(node, parent, window) ?: return false
            live += node
            for (i in 0 until node.childCount) if (!active() || !visit(node.getChild(i) ?: return false, index, depth + 1)) return false
            return true
        }
        if (!visit(root, -1, 0)) return null
        val screen = PublicScreen.parse(window, pkg, nodes) ?: return null
        if (!active()) return null
        snapshot.set(screen to live)
        return screen
    }

    fun perform(screen: PublicScreen, command: ControlCommand, authorized: () -> Boolean = { true }): Boolean {
        val (current, live) = snapshot.getAndSet(null) ?: return false
        if (current != screen) return false
        val index = current.target(command) ?: return false
        val node = live[index]
        val expected = current.nodeAt(index)
        if (!active() || !authorized() || describe(node, expected.parent, current.window) != expected ||
            !active() || !authorized()) return false
        return when (command.action) {
            "click", "back" -> node.performAction(Node.ACTION_CLICK)
            "input" -> node.performAction(Node.ACTION_SET_TEXT, Bundle().apply {
                putCharSequence(Node.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, command.text)
            })
            "scroll_down" -> node.performAction(Node.ACTION_SCROLL_FORWARD)
            "scroll_up" -> node.performAction(Node.ACTION_SCROLL_BACKWARD)
            else -> false
        }
    }
}
