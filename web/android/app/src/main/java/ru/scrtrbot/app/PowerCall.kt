package ru.scrtrbot.app

import java.util.UUID

// Main thread only. An exported launcher intent is not itself authority to start a call.
internal class PowerCall {
    private data class Request(val action: String, val host: String, val started: Long)
    private var request: Request? = null
    private var accepted = false

    fun issue(host: String, now: Long): String {
        val action = "ru.scrtrbot.app.POWER." + UUID.randomUUID()
        request = Request(action, host, now)
        accepted = false
        return action
    }

    fun accept(action: String?, host: String?, now: Long): Boolean {
        val current = request ?: return false
        if (accepted || action != current.action) return false
        if (host != current.host || now - current.started !in 0L until 15_000L) {
            request = null
            return false
        }
        accepted = true
        return true
    }

    val pendingId get() = if (accepted) request?.action else null

    fun take(id: String?, host: String?, now: Long): Boolean {
        if (!accepted) return false
        val current = request ?: return false
        if (id != current.action) return false
        cancel()
        return host == current.host && now - current.started in 0L until 15_000L
    }

    fun cancel() {
        request = null
        accepted = false
    }

    fun undelivered(action: String) = !accepted && request?.action == action
    val awaitingActivity get() = request != null && !accepted
    val pending get() = accepted
}
