package ru.scrtrbot.app

val delivered = setOf("done", "posted", "uncertain", "fired")
val finished = delivered + setOf("cancelled", "forgotten")

fun reconcile(local: String, desired: String, observed: String, samePlace: Boolean): String = when {
    desired == "forget" -> "forgotten"
    local in delivered -> local
    observed in delivered -> observed
    desired == "cancel" -> "cancelled"
    local in finished -> local
    observed in finished -> observed
    !samePlace || local.isEmpty() -> "pending"
    else -> local
}
