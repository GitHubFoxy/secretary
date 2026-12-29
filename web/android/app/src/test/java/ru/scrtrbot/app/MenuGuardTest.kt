package ru.scrtrbot.app
import org.junit.Assert.*
import org.junit.Test

class MenuGuardTest {
    @Test fun requiresPublicHeading() {
        val guard = MenuGuard(false)
        guard.see("Меню", false)
        guard.see("Меню • Открыто", true)
        assertNull(guard.confirmed())
        guard.see("Меню", true)
        assertEquals("меню", guard.confirmed())
        guard.see("История заказов", false)
        assertNull(guard.confirmed())
    }
    @Test fun rejectsSensitiveDestinations() {
        for (text in listOf("Профиль","Войти","Оплата","Телефон","Мои заказы","Адрес","Корзина","123456789")) {
            val guard = MenuGuard(false)
            guard.see("Купоны", true)
            guard.see(text, false)
            assertNull(guard.confirmed())
        }
    }
}
