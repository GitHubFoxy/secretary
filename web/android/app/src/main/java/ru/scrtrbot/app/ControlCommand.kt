package ru.scrtrbot.app

internal data class ControlCommand(
    val action: String, val screen: String?, val element: String?, val text: String?
) {
    fun valid(demo: Boolean, apps: Boolean = false): Boolean {
        val plain = screen == null && element == null && text == null
        if (action == "open") return plain
        if (!demo && !apps) return plain && action in setOf("swipe_up", "swipe_down", "scroll_up", "scroll_down")
        if (action == "inspect") return plain
        if (screen.isNullOrEmpty()) return false
        if (apps && action in setOf("click", "input")) {
            if (element.isNullOrBlank() || element.length > 64) return false
            return if (action == "click") text == null
                else text != null && text.isNotBlank() && searchText.matches(text)
        }
        return when (action) {
            "click" -> text == null && (element == "show_cart" || element?.matches(Regex("add_[1-4]")) == true)
            "input" -> element == "search" && text != null && text.isNotBlank() && searchText.matches(text)
            "back", "scroll_up", "scroll_down" -> element == null && text == null
            else -> false
        }
    }

    companion object {
        val searchText = Regex("[\\p{L} ]{1,40}")
    }
}

internal data class ControlElement(val id: String, val label: String, val actions: List<String>)
