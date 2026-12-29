package ru.scrtrbot.app

// Only dictionary entries and bounded serving sizes may appear in the result.
private val dishes = listOf(
    "Крылья", "Острые крылья", "Крылышки", "Острые крылышки", "Крылья острые", "Куриные крылья",
    "Стрипсы", "Острые стрипсы", "Стрипсы острые", "Оригинальные стрипсы", "Ножки", "Острые ножки",
    "Наггетсы", "Куриные наггетсы", "Курица", "Куриное филе", "Булочка", "Сыр", "Салат", "Томаты",
    "Бургер", "Острый бургер", "Классический бургер", "Чизбургер", "Чизбургер де люкс", "Шефбургер",
    "Острый шефбургер", "Шефбургер острый", "Шефбургер оригинальный", "Твистер", "Острый твистер",
    "Твистер оригинальный", "Твистер острый", "Айтвистер", "Боксмастер", "Острый боксмастер",
    "Баскет", "Бакет", "Баскет дуэт", "Комбо", "Ролл", "Картофель фри", "Картофель по-деревенски",
    "Картофель фри малый", "Картофель фри стандартный", "Картофель фри большой", "Фри",
    "Соус", "Сырный соус", "Соус сырный", "Чесночный соус", "Соус барбекю", "Кетчуп",
    "Картофель", "Лимонад", "Куриный ролл", "Большой бургер", "Яблочный сок", "Пирожок",
    "Морс", "Рис", "Грибной суп", "Сырные палочки", "Какао", "Луковые кольца", "Томатный сок",
    "Куриный суп", "Капучино", "Вишнёвый пирог", "Суп", "Сок", "Пирог", "Пицца", "Паста",
    "Напиток", "Кола", "Вода", "Кофе", "Чай", "Мороженое"
).associateBy { it.lowercase() }

private val portions = mapOf(
    "крыльев" to "Крылья", "острых крыльев" to "Острые крылья",
    "стрипсов" to "Стрипсы", "острых стрипсов" to "Острые стрипсы", "наггетсов" to "Наггетсы"
)
private val servingSize = Regex("""([а-яё -]+?) ([1-9][0-9]?)\s*шт\.?""")
private val counted = Regex("""([1-9][0-9]?) (?:шт\.? )?([а-яё -]+)""")
private val coupon = Regex("""^купон(?: №?\s?[0-9]{1,2})?(?:[: ]+|$)""")
private val spaces = Regex("""[\t \u00a0\u202f]+""")
// Russian Tesseract often reads ₽ as Р and the middle dot as a colon.
private val rubles = Regex("""(?: *[·:] *| )([1-9][0-9]{0,3}) *(?:₽|р\.?|руб\.?)$""")

private fun servingName(value: String): String? {
    dishes[value]?.let { return it }
    servingSize.matchEntire(value)?.let {
        val name = dishes[it.groupValues[1]] ?: return null
        return "$name ${it.groupValues[2]} шт."
    }
    val match = counted.matchEntire(value) ?: return null
    val part = match.groupValues[2]
    val name = portions[part] ?: dishes[part] ?: return null
    return "$name ${match.groupValues[1]} шт."
}

internal data class MenuLine(val text: String, val reliable: Boolean = true)

private val headings = setOf("меню", "меню • открыто", "каталог", "купоны", "все купоны", "акции")
private val privateMarker = Regex(
    """профил|аккаунт|заказ|телеф|номер|адрес|достав|корзин|итог|оплат|баланс|карт[аы]|имя|код|почт|защищ|profile|phone|order|@|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]"""
)
private val phone = Regex("""(?:\d[ ()+.-]*){7}|\d{5}|\+ *[78] *[(0-9]""")
private val standalonePrice = Regex("""[0-9]+ *(?:₽|р\.?|руб\.?)""")

internal fun parseMenu(text: String) = parseMenu(text.lines().map { MenuLine(it) })

internal fun parseMenu(lines: List<MenuLine>): List<Pair<String, Int>> {
    if (lines.sumOf { it.text.length } > 4096) return emptyList()
    val result = linkedSetOf<Pair<String, Int>>()
    var composition: MenuLine? = null
    var couponHeader = false
    for ((raw, reliable) in lines) {
        val line = spaces.replace(raw, " ").trim(' ').lowercase()
        // Check before dropping even clipped or uncertain words.
        if (privateMarker.containsMatchIn(line) || phone.containsMatchIn(line)) return emptyList()
        if (line.isEmpty()) continue
        val prefix = composition
        composition = null
        val inCoupon = couponHeader || coupon.containsMatchIn(line)
        couponHeader = false
        if (line.endsWith(',') || line.endsWith('+')) {
            composition = MenuLine(line.replaceFirst(coupon, ""), reliable && inCoupon)
            continue
        }
        if (!reliable || line in headings || standalonePrice.matches(line)) continue
        val row = line.replaceFirst(coupon, "")
        if (row.isEmpty()) {
            couponHeader = true
            continue
        }
        if (row.length > 160) continue
        val price = rubles.find(row) ?: continue
        val label = row.substring(0, price.range.first)
        // Only a marked coupon list can wrap. A standalone amount never completes another row.
        val wrapped = prefix != null && row == line && price.value.trimStart().first() in "·:"
        if (wrapped && !prefix.reliable) continue
        val parts = (if (wrapped) prefix.text + label else label).split(',', '+')
        if (parts.size > 6) continue
        val names = parts.mapNotNull { servingName(it.trim(' ')) }
        if (names.size != parts.size) {
            if (parts.size > 1) return emptyList()
            continue
        }
        val name = names.first() + names.drop(1).joinToString("") { ", " + it.lowercase() }
        result.add(name to price.groupValues[1].toInt())
    }
    return result.toList()
}
