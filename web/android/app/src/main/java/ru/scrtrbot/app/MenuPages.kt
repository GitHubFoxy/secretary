package ru.scrtrbot.app

/** No screenshots or raw OCR are retained. The same product can have several prices. */
internal class MenuPages {
    private val seen = linkedMapOf<Pair<String, Int>, Pair<String, Int>>()
    private var previous: List<Pair<String, Int>>? = null
    var count = 0
        private set
    val items get() = seen.values.toList()

    fun add(page: List<Pair<String, Int>>): String? {
        if (page.isEmpty()) return "unreadable"
        count++
        val keys = page.map { (name, price) ->
            val display = name.trim().replace(Regex("\\s+"), " ")
            val key = display.lowercase().replace('ё','е') to price
            if (seen.size < 100) seen.putIfAbsent(key, display to price)
            key
        }
        if (keys == previous) return "unchanged"
        previous = keys
        return if (count >= 20 || seen.size >= 100) "limit" else null
    }
}
