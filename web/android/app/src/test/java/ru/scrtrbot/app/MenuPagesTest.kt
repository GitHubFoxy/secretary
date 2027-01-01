package ru.scrtrbot.app
import org.junit.Assert.*
import org.junit.Test

class MenuPagesTest {
    @Test fun overlapsAndEnd() {
        val pages = MenuPages()
        val wings = "Острые крылья" to 249
        val sauce = "Сырный соус" to 49
        assertNull(pages.add(listOf(wings, sauce)))
        val second = listOf("сырный   СОУС" to 49, wings.first to 279)
        assertNull(pages.add(second))
        assertEquals("unchanged", pages.add(second))
        assertEquals(listOf(wings, sauce, wings.first to 279), pages.items)
        assertEquals("unreadable", pages.add(emptyList()))
    }
    @Test fun bounded() {
        val p = MenuPages()
        repeat(19) { assertNull(p.add(listOf("Крылья" to 100 + it))) }
        assertEquals("limit", p.add(listOf("Крылья" to 200)))
    }
}
