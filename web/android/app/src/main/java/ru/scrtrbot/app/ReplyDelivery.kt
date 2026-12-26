package ru.scrtrbot.app

internal fun diagnosticMessage(host: String, cursor: Long, reason: String) = mapOf(
    "type" to "notificationDiagnostic", "replyHost" to host, "cursor" to cursor,
    "id" to 1, "device" to "android", "reason" to reason
)

// notify/cancel return before Android updates activeNotifications. A successful
// binder call alone is not evidence that a card appeared or disappeared.
internal class ReplyDelivery(
    private val enabled: () -> Boolean,
    private val active: (Long) -> Boolean,
    private val post: (Reply) -> Unit,
    private val remove: (Long) -> Unit,
    private val later: (() -> Unit) -> Unit,
    private val diagnostic: (Long, String) -> Unit
) {
    fun show(reply: Reply): Boolean {
        val cursor = reply.cursor
        try {
            if (active(cursor)) {
                diagnostic(cursor, "duplicate")
                return true
            }
            if (!enabled()) {
                diagnostic(cursor, "disabled")
                return false
            }
            post(reply)
        } catch (_: RuntimeException) {
            diagnostic(cursor, "failed")
            return false
        }
        confirm(cursor, true)
        return true
    }

    fun cancel(cursor: Long): Boolean {
        val existed = runCatching { active(cursor) }.getOrNull()
        try {
            remove(cursor)
        } catch (_: RuntimeException) {
            diagnostic(cursor, "failed")
            return false
        }
        if (existed == true) confirm(cursor, false)
        return true
    }

    private fun confirm(cursor: Long, shown: Boolean) {
        later {
            if (runCatching { active(cursor) }.getOrNull() == shown)
                diagnostic(cursor, if (shown) "shown" else "closed")
        }
    }
}
