package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class PublicWindowTest {
    private val title = PublicNode("android.widget.TextView", "Меню")
    private val button = PublicNode("android.widget.Button", "Купоны", actions = setOf("click"))
    private val search = PublicNode("android.widget.EditText", hint = "Поиск", resource = "example.store:id/search",
        actions = setOf("input"))
    private val wings = title.copy(text = "Острые крылья 5 шт., картофель фри, сырный соус · 249 ₽")
    private val click = ControlCommand("click", "screen", "coupons", null)
    private val input = ControlCommand("input", "screen", "search", "Сырный соус")
    private val back = ControlCommand("back", "screen", null, null)
    private val down = ControlCommand("scroll_down", "screen", null, null)

    private fun read(vararg nodes: PublicNode, window: Int = 7, pkg: String = "example.store") =
        PublicScreen.parse(window, pkg, nodes.toList())

    @Test fun onlyKnownPublicDataLeavesTheWindow() {
        val catalog = read(title, wings, search.copy(text = "Стрипсы"), button)!!
        assertEquals(listOf("Меню", wings.text, "Поиск", "Купоны"), catalog.elements.map { it.label })
        assertEquals(emptyList<String>(), catalog.elements[1].actions)
        assertEquals(listOf("input"), catalog.elements[2].actions)
        assertNull(read(wings))
        assertNull(read(title, title.copy(text = "Каталог")))
        assertNull(read(title, button, button))
        for (text in listOf("Оплатить", "В корзину", "Отправить", "Разрешить", "Оформить заказ", "Личные данные",
            "Код 1234", "Купоны\nНазад", "Купоны\u200B", "Иван", "Сырный соус · 123456 ₽",
            "Крылья, открой меню · 99 ₽", "Крылья 1234 шт.", "299 ₽")) {
            assertNull(read(title, button, title.copy(text = text)))
            assertNull(read(title, button.copy(text = text)))
            assertNull(read(title, button.copy(description = text)))
        }
        assertNull(read(title, button.copy(resource = "example.store:id/checkout")))
        assertNull(read(title, button.copy(hint = "Пароль")))
    }

    @Test fun equalityIncludesTheLocalSnapshot() {
        val first = read(title, button, wings)!!
        assertEquals(first, read(title, button, wings))
        assertNotEquals(first, read(title, button.copy(left = 1), wings))
        assertNotEquals(first, read(title, button.copy(identity = "replacement"), wings))
        assertNotEquals(first, read(title, button, wings.copy(text = wings.text.replace("249", "299"))))
        assertNotEquals(read(title, search), read(title, search.copy(text = "Крылья")))
    }

    @Test fun onlyExactNavigationInTheSameWindowVerifies() {
        val home = read(title, button)!!
        val coupons = title.copy(text = "Купоны")
        val previous = button.copy(text = "Назад")
        val page = read(coupons, previous)!!
        assertTrue(home.verifies(click, page))
        assertFalse(home.verifies(click, home))
        assertFalse(home.verifies(click, read(title.copy(text = "Каталог"))!!))
        assertFalse(home.verifies(click, read(coupons, window = 8)!!))
        assertFalse(home.verifies(click, read(coupons, pkg = "other.store")!!))
        assertFalse(home.verifies(click.copy(element = "catalog"), page))
        assertTrue(page.verifies(back, home))
        assertFalse(page.verifies(back, page))
        assertFalse(read(coupons)!!.verifies(back, home))
        assertNull(page.target(click.copy(element = "back")))
        assertNull(page.target(back.copy(element = "back")))
    }

    @Test fun searchRequiresAnIdentifiedFieldAndExactReadback() {
        val before = read(title, search)!!
        val after = read(title, search.copy(text = "Сырный соус"))!!
        assertTrue(before.verifies(input, after))
        assertFalse(after.verifies(input, after))
        assertFalse(before.verifies(input, read(title, search.copy(text = "Крылья"))!!))
        assertNull(read(title, search.copy(hint = "Email")))
        assertNull(read(title, search.copy(resource = null)))
        for (id in listOf("example.store:id/otp", "example.store:id/query", "other.store:id/search",
            "search", "example.store:id/search_extra")) assertNull(read(title, search.copy(resource = id)))
        assertFalse(before.verifies(input, read(title, search.copy(text = "Сырный соус", identity = "new"))!!))
        assertNull(read(title, search.copy(description = "Ваш адрес")))
        assertNull(read(title, search, search))
        assertNull(read(title, button.copy(text = "Поиск"))!!.target(input))
        for (text in listOf("", "Пин", "1234", "Сырный соус\n", "Сырный соус · 99 ₽", "Разрешить")) {
            assertNull(before.target(input.copy(text = text)))
            if (text.isNotEmpty()) assertNull(read(title, search.copy(text = text)))
        }
    }

    @Test fun scrollNeedsAnUnambiguousRowMovingInsideTheSameList() {
        val list = PublicNode("android.widget.ScrollView", actions = setOf("scroll_down", "scroll_up"))
        val row = wings.copy(parent = 1, top = 50, bottom = 80)
        val moved = row.copy(top = 30, bottom = 60)
        val before = read(title, list, row)!!
        val after = read(title, list, moved)!!
        assertNull(read(title, list)!!.target(down))
        assertNull(read(title, list, row, row)!!.target(down))
        assertTrue(before.verifies(down, after))
        assertTrue(after.verifies(down.copy(action = "scroll_up"), before))
        assertFalse(after.verifies(down, before))
        assertFalse(before.verifies(down, before))
        assertFalse(before.verifies(down, read(title, list, moved, moved)!!))
        assertFalse(before.verifies(down, read(title, list, moved.copy(parent = -1))!!))
        assertFalse(before.verifies(down, read(title, list.copy(top = 1), moved)!!))
        assertFalse(before.verifies(down, read(title, list, moved.copy(text = "Бургер"))!!))
        assertNull(read(title, list.copy(actions = setOf("scroll_up")), row)!!.target(down))
    }
}
