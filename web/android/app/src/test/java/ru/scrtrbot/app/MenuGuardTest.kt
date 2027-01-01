package ru.scrtrbot.app
import org.junit.Assert.*
import org.junit.Test

class MenuGuardTest {
    @Test fun requiresPublicHeading() {
        val guard = MenuGuard(false)
        guard.see("Меню", false, 80)
        guard.see("Меню • Открыто", true, 80)
        assertNull(guard.confirmed(100))
        guard.see("Меню", true, 80)
        assertEquals("меню", guard.confirmed(100))
        assertNull(guard.confirmed(79))
        guard.see("История заказов", false, 80)
        assertNull(guard.confirmed(100))
    }
    @Test fun rejectsSensitiveDestinations() {
        for (text in listOf("Профиль","Войти","Оплата","Телефон","Мои заказы","Адрес","Корзина","123456789")) {
            val guard = MenuGuard(false)
            guard.see("Купоны", true, 80)
            guard.see(text, false, 80)
            assertNull(guard.confirmed(100))
        }
    }
}
