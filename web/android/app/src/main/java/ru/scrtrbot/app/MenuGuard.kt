package ru.scrtrbot.app

/** Reject non-catalog destinations even when the app keeps the same window id. */
internal class MenuGuard(private val lab: Boolean) {
    private var title: String? = null
    private var titleBottom = -1
    private var unsafe = false

    fun see(label: String, heading: Boolean, bottom: Int) {
        val text = label.trim().lowercase()
        if (privateText.containsMatchIn(text)) unsafe = true
        if (!heading) return
        if (text in titles || lab && text in labTitles) {
            if (title != null && title != text) unsafe = true
            title = text
            titleBottom = maxOf(titleBottom, bottom)
        }
    }

    fun confirmed(listTop: Int) = title?.takeUnless { unsafe || titleBottom > listTop }

    companion object {
        private val titles = setOf("меню","каталог","купоны","все купоны","меню rostic’s","меню rostic's")
        private val labTitles = setOf("меню • открыто", "меню • защищено")
        private val privateText = Regex("профил|аккаунт|заказ|корзин|оформлен|оплат|банк|карт[аыу]|телефон|адрес|баланс|парол|личн|войти|истори|логин|почт|код подтверждения|достав[кч]|checkout|account|payment|order|profile|password|@|(?:[0-9][ ().-]*){7}")
    }
}
