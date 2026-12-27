package ru.scrtrbot.app

import java.util.UUID

// Main thread only. An exported launcher intent is not itself authority to start a call.
internal class PowerCall {
    private data class Request(val action: String, val host: String?, val started: Long, var forwarded: Boolean = false) {
        fun validFor(target: String?, now: Long) = host == target && now - started in 0L until 15_000L
    }
    private var request: Request? = null
    private var accepted = false

    // A second onShow during cold startup must not replace the intent already
    // en route. A missing Host authorizes opening setup only, never a call.
    fun begin(host: String?, now: Long): String? {
        val current = request
        if (current?.validFor(host, now) == true) return null
        return issue(host, now)
    }

    fun issue(host: String?, now: Long): String {
        val action = "ru.scrtrbot.app.POWER." + UUID.randomUUID()
        request = Request(action, host, now)
        accepted = false
        return action
    }

    fun forward(action: String?, host: String?, now: Long, unlocked: Boolean): Boolean {
        val current = request ?: return false
        if (current.action != action || accepted || current.forwarded) return false
        if (!unlocked || !current.validFor(host, now)) {
            cancel()
            return false
        }
        current.forwarded = true
        return true
    }

    fun accept(action: String?, host: String?, now: Long): Boolean {
        val current = request ?: return false
        if (accepted || action != current.action) return false
        if (host == null || !current.validFor(host, now)) {
            request = null
            return false
        }
        accepted = true
        return true
    }

    val pendingId get() = if (accepted) request?.action else null

    fun alreadyAccepted(action: String?) = action != null && pendingId == action

    fun take(id: String?, host: String?, now: Long): Boolean {
        if (!accepted) return false
        val current = request ?: return false
        if (id != current.action) return false
        cancel()
        return host != null && current.validFor(host, now)
    }

    fun cancel() {
        request = null
        accepted = false
    }

    fun expireUndelivered(action: String): Boolean {
        if (!undelivered(action)) return false
        cancel()
        return true
    }

    fun undelivered(action: String) = !accepted && request?.action == action
    val awaitingActivity get() = request != null && !accepted
    val pending get() = accepted
}
