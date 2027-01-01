package ru.scrtrbot.app

import java.net.URI

internal data class ConnectRequest(
    val challenge: String, val origin: String, val device: String, val action: String, val expiresAt: Long
) {
    fun valid(host: String?, page: String?, lab: Boolean, now: Long): Boolean {
        if (origin != host || origin.length > 64 || expiresAt <= now || expiresAt > now + 120_000 ||
            action !in setOf("login", "bind") || !Regex("[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]").matches(challenge) ||
            !Regex("[A-Za-z0-9А-Яа-яЁё][A-Za-z0-9А-Яа-яЁё .()-]{0,39}").matches(device) || device != device.trim()) return false
        val uri = runCatching { URI(page ?: return false) }.getOrNull() ?: return false
        if (uri.host == null || uri.rawUserInfo != null || origin != "${uri.scheme}://${uri.rawAuthority}") return false
        return uri.scheme == "https" || lab && origin == "http://localhost:17884"
    }

    fun bytes() = "SecretaryConnect/v1\n$action\n$origin\n$device\n$challenge\n$expiresAt".toByteArray()
}

internal enum class ConnectDelivery { IGNORE, REJECT, DELIVER }

internal fun <C : Any, A : Any> connectDelivery(call: C, pending: C?, owner: A, resumed: A?): ConnectDelivery =
    when {
        pending !== call -> ConnectDelivery.IGNORE
        resumed !== owner -> ConnectDelivery.REJECT
        else -> ConnectDelivery.DELIVER
    }
