package ru.scrtrbot.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ControlCommandTest {
    private val add = ControlCommand("click", "screen", "add_1", null)
    private val search = ControlCommand("input", "screen", "search", "Острый соус")
    private val catalog = CouponScreen(3, false, listOf(0,0,0,0), "", emptyList(), emptyMap())

    @Test fun demoActionsAreBoundToSpecificControls() {
        assertTrue(add.valid(true))
        assertTrue(search.valid(true))
        assertFalse(add.copy(screen = null).valid(true))
        assertFalse(add.copy(element = "checkout").valid(true))
        assertFalse(add.copy(element = "coupon_1").valid(true))
        assertFalse(search.copy(element = "add_1").valid(true))
        for (text in listOf(" ", "А".repeat(41), "Сыр\nОстрый", "1234", "Код!", "A\u200bB"))
            assertFalse(search.copy(text = text).valid(true))
    }

    @Test fun legacyAppsOnlyAcceptPlainLaunchAndGestures() {
        assertFalse(add.valid(false))
        assertFalse(search.valid(false))
        assertFalse(ControlCommand("inspect", null, null, null).valid(false))
        for (action in listOf("open", "swipe_up", "swipe_down", "scroll_down", "scroll_up")) {
            val command = ControlCommand(action, null, null, null)
            assertTrue(command.valid(false))
            assertFalse(command.copy(element = "add_1").valid(false))
            if (action != "open") assertFalse(command.valid(true))
        }
    }

    @Test fun addRequiresExactlyOneIncrementInTheSameCatalogWindow() {
        val added = catalog.copy(quantities = listOf(1,0,0,0))
        assertTrue(catalog.verifies(add, added))
        assertFalse(catalog.verifies(add, added.copy(quantities = listOf(0,1,0,0))))
        assertFalse(catalog.verifies(add, catalog))
        assertFalse(catalog.verifies(add, added.copy(quantities = listOf(2,0,0,0))))
        assertFalse(catalog.verifies(add, added.copy(window = 4)))
        assertFalse(catalog.verifies(add, added.copy(cart = true)))
    }

    @Test fun searchAndNavigationRequireTheirOwnPostconditions() {
        val filtered = catalog.copy(query = "Острый соус")
        assertTrue(catalog.verifies(search, filtered))
        assertFalse(filtered.verifies(search, filtered))
        assertFalse(catalog.verifies(search, filtered.copy(query = "Сыр")))
        val cart = catalog.copy(cart = true)
        val show = add.copy(element = "show_cart")
        val back = ControlCommand("back", "screen", null, null)
        assertTrue(catalog.verifies(show, cart))
        assertTrue(cart.verifies(back, catalog))
        assertFalse(cart.verifies(back, cart))
        assertFalse(catalog.verifies(show, cart.copy(quantities = listOf(1,0,0,0))))
    }
}
