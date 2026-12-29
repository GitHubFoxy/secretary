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

internal fun parseMenu(text: String): List<Pair<String, Int>> {
    if (text.length > 4096) return emptyList()
    val result = linkedMapOf<String, Int>()
    var pending = ""
    for (raw in text.lineSequence()) {
        val line = spaces.replace(raw, " ").trim(' ').lowercase()
        if (line.isEmpty()) continue
        if (pending.isEmpty() && line in setOf("меню", "каталог", "купоны", "все купоны", "акции")) continue
        val row = if (pending.isEmpty()) line.replaceFirst(coupon, "") else "$pending $line"
        if (row.length > 160) return emptyList()
        val price = rubles.find(row)
        if (price == null) {
            pending = row
            continue
        }
        val parts = row.substring(0, price.range.first).split(',', '+')
        if (parts.size > 6) return emptyList()
        val names = parts.map { servingName(it.trim(' ')) ?: return emptyList() }
        val name = names.first() + names.drop(1).joinToString("") { ", " + it.lowercase() }
        val amount = price.groupValues[1].toInt()
        if (result.put(name, amount)?.let { it != amount } == true) return emptyList()
        pending = ""
    }
    return if (pending.isEmpty()) result.toList() else emptyList()
}
