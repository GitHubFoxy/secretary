package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class MenuParserTest {
    @Test fun couponAndWrappedComposition() {
        assertEquals(listOf("Острые крылья 5 шт., картофель фри, сырный соус" to 249),
            parseMenu("КУПОН 01\nОстрые крылья 5 шт., картофель фри,\nсырный соус · 249 ₽"))
        assertEquals(listOf("Острые крылья 5 шт., сырный соус" to 199),
            parseMenu("Купон №2: 5 острых крыльев + сырный соус\n199 руб."))
    }

    @Test fun preservesOrderAndCollapsesOnlyIdenticalOffers() {
        assertEquals(listOf("Бургер" to 120, "Кола" to 79),
            parseMenu("Меню\nБУРГЕР 120₽\nКола : 79 Р\nБургер 120 ₽"))
        assertTrue(parseMenu("Бургер 120 ₽\nБургер 130 ₽").isEmpty())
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
            "Кола 10000 ₽", "99 ₽", "Кола 1 200 ₽", "Кола 99 ₽ 89 ₽", "Кола\nБургер 199 ₽",
            "Кола 99 ₽\nСыр", "Купон 42 ₽", "Кола 123 шт. 50 ₽")) {
            assertTrue(row, parseMenu(row).isEmpty())
        }
    }
}
