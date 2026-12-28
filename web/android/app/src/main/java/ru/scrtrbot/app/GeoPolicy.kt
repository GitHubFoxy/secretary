package ru.scrtrbot.app

val posted = setOf("done", "posted", "uncertain")
val delivered = posted + "fired"
val finished = delivered + setOf("cancelled", "forgotten")

fun reconcile(local: String, desired: String, observed: String, samePlace: Boolean): String = when {
    desired == "forget" -> "forgotten"
    local in posted -> local
    observed in posted -> observed
    desired == "cancel" -> "cancelled"
    local in finished -> local
    observed in finished -> observed
    !samePlace || local.isEmpty() -> "pending"
    else -> local
}

fun canEdit(displayed: String, current: String) = displayed == current

fun removed(id: String, pending: Map<String, String>, successful: Set<String>) =
    pending.none { (request, owner) -> owner == id && request !in successful }

fun placeKey(place: String, id: String) = when (place) {
    "home" -> "home"
    "office" -> "office:$id"
    else -> error("Неизвестное место")
}

fun shouldNotify(phase: String, desired: String, manual: Boolean = false): Boolean {
    if (desired != "active" && desired != "complete") return false
    return if (manual) phase == "uncertain" else phase == "fired"
}

private val sessionCookie = Regex("secretary=[a-f0-9]{64}")

fun geoCookie(header: String?) = header?.split(';')?.map { it.trim() }?.singleOrNull(sessionCookie::matches)

enum class GeoReply { OFFLINE, REVOKED, SEND, APPLY }

fun geoReply(probe: Boolean, sameSession: Boolean, status: Int?, expected: String, actual: String?,
             unauthorized: Boolean): GeoReply = when {
    !sameSession -> GeoReply.OFFLINE
    status == 401 && unauthorized -> GeoReply.REVOKED
    status != 200 || actual != expected -> GeoReply.OFFLINE
    probe -> GeoReply.SEND
    else -> GeoReply.APPLY
}

fun needsPauseEvent(rev: Long, reason: String, previousRev: Long, previousReason: String) =
    rev != previousRev || reason != previousReason
