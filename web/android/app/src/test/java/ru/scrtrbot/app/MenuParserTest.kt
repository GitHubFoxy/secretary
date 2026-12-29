package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class MenuParserTest {
    @Test fun couponAndWrappedComposition() {
        assertEquals(listOf("Острые крылья 5 шт., картофель фри, сырный соус" to 249),
            parseMenu("КУПОН 01\nОстрые крылья 5 шт., картофель фри,\nсырный соус · 249 ₽"))
        assertEquals(listOf("Острые крылья 5 шт., сырный соус" to 199),
            parseMenu("Купон №2: 5 острых крыльев + сырный соус 199 руб."))
    }

    @Test fun preservesOrderAndCollapsesOnlyIdenticalOffers() {
        assertEquals(listOf("Бургер" to 120, "Кола" to 79),
            parseMenu("Меню\nБУРГЕР 120₽\nКола : 79 Р\nБургер 120 ₽"))
        assertEquals(listOf("Бургер" to 120, "Бургер" to 130), parseMenu("Бургер 120 ₽\nБургер 130 ₽"))
    }

    @Test fun rejectsUnknownAndPrivateContentAcrossTheWholeFrame() {
        for (privateText in listOf("Телефон +7 000 000 00 00", "Адрес", "Итого 499 ₽",
            "Имя 200 ₽", "Код 1234", "user@example.invalid", "Бургер, секрет 199 ₽",
            "Купон 123456", "Кола\u202e 123 ₽", "Бургер 199 ₽ заказать")) {
            assertTrue(parseMenu("Кола 89 ₽\n$privateText").isEmpty())
            assertTrue(parseMenu("$privateText\nКола 89 ₽").isEmpty())
        }
    }

    @Test fun ambiguousAmountsAndDanglingLinesAreNotPrices() {
        for (row in listOf("Бургер 123", "Кола 0 ₽", "Кола 02 ₽", "Кола 99,99 ₽", "Кола -12 ₽",
            "Кола 10000 ₽", "99 ₽", "Кола 1 200 ₽", "Кола 99 ₽ 89 ₽", "Кола\n199 ₽",
            "Кола\nСыр", "Купон 42 ₽", "Кола 123 шт. 50 ₽")) {
            assertTrue(row, parseMenu(row).isEmpty())
        }
    }
    @Test fun clippedRowsAndUncertainPricesDoNotPoisonOtherRows() {
        assertEquals(listOf("Картофель" to 139, "Лимонад" to 109), parseMenu(listOf(
            MenuLine("ые крылья 249 ₽"), MenuLine("Картофель 139 ₽"),
            MenuLine("Бургер 399 ₽", false), MenuLine("Лимонад 109 ₽"), MenuLine("Сырный со")
        )))
    }

    @Test fun noCrossRowPriceOrNameInference() {
        assertEquals(listOf("Чай" to 79, "Куриный ролл" to 259), parseMenu(
            "Кола\n99 ₽\nБольшой\nЧай 79 ₽\nКуриный ролл 259 ₽\nКофе\n119 Р\nСок"))
        assertTrue(parseMenu("Бургер 99 ₽ Кола 88 ₽").isEmpty())
        assertTrue(parseMenu(listOf(MenuLine("Купон 1: Бургер,", false), MenuLine("Соус · 199 ₽"))).isEmpty())
    }

    @Test fun sensitiveMarkersVetoEvenUnreliableRows() {
        for (marker in listOf("Профиль", "Мои заказы", "Заказ № 1", "8 (000) 000-00-00", "Телефон", "Корзина")) {
            assertTrue(parseMenu(listOf(MenuLine("Чай 79 ₽"), MenuLine(marker, false))).isEmpty())
        }
    }

    @Test fun differentOffersSurviveScrolling() {
        assertEquals(listOf("Сырный соус" to 59, "Рис" to 149, "Сырный соус" to 49),
            parseMenu("Сырный соус 59 ₽\nРис 149 ₽\nСырный соус 49 ₽\nСырный соус 59 ₽"))
    }
}
