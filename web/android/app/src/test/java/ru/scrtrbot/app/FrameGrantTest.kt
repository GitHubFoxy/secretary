package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class FrameGrantTest {
    @Test fun excludesColorTransparencyAndDenseImages() {
        val black = -16777216
        assertTrue(plainGlyph(intArrayOf(-1, -1, black)))
        for (sample in listOf(0, -65536, -1)) assertFalse(plainGlyph(intArrayOf(-1, -1, sample)))
        assertFalse(plainGlyph(intArrayOf(-1, black, black)))
    }
    @Test fun onlyPricedPublicRows() {
        assertTrue(pricedMenuRow("Крылья · 249 ₽"))
        for (text in listOf("", "Профиль", "Код 1234", "QR", "249 ₽", "Крылья · 249 ₽\nАдрес", "Карта 249 ₽"))
            assertFalse(text, pricedMenuRow(text))
    }
    @Test fun onlyOneLaunchAndOneFirstFrame() {
        val grant = FrameGrant()
        assertFalse(grant.begin("screenshot", emptySet()))
        assertTrue(grant.begin("open", emptySet()))
        assertFalse(grant.begin("open", emptySet()))
        grant.opened()
        for (action in listOf("click","inspect","scroll_down","open","screenshot_next"))
            assertFalse(grant.begin(action, emptySet()))
        for (key in listOf("screen","element","text","x","y"))
            assertFalse(grant.begin("screenshot", setOf(key)))
        assertTrue(grant.begin("screenshot", setOf("target","id","action","token","expires")))
        assertFalse(grant.begin("screenshot_next", emptySet()))
        assertTrue(grant.distinct("a"))
        assertFalse(grant.distinct("a"))
        assertFalse(grant.approved(false))
        assertFalse(grant.begin("screenshot_next", emptySet()))
    }

    @Test fun atMostTenFramesIncludingFirst() {
        val grant = FrameGrant()
        grant.opened()
        repeat(10) {
            val action = if (it == 0) "screenshot" else "screenshot_next"
            assertTrue(grant.begin(action, emptySet()))
            assertFalse(grant.begin(action, emptySet()))
            assertTrue(grant.distinct(it.toString()))
            assertEquals(it < 9, grant.approved(true))
        }
        assertFalse(grant.begin("screenshot_next", emptySet()))
    }
}
