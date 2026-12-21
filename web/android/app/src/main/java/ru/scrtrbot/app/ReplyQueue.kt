package ru.scrtrbot.app

import java.util.TreeMap

internal data class Reply(val cursor: Long, val text: String, val receivedAt: Long = System.nanoTime())

internal fun replyPath(action: String?, scope: String): String? {
    if (scope.isEmpty() || action == null || !action.startsWith("reply.$scope.")) return null
    val id = action.substringAfter("reply.$scope.")
    if (id.startsWith("legacy-")) return "/?secretary"
    val cursor = id.toLongOrNull() ?: return null
    return if (cursor > 0 && id == cursor.toString()) "/?secretary&reply=$cursor" else null
}

// One queue per socket. Live events may arrive before the first page or between pages.
internal class ReplyQueue(
    private val save: (Long) -> Unit,
    private val request: (Long) -> Unit,
    private val later: (Long, () -> Unit) -> Unit,
    private val show: (Reply) -> Unit,
    private val cancel: (Long) -> Unit
) {
    private val pending = TreeMap<Long, Reply>()
    private val seen = mutableSetOf<Long>()
    private var position = 0L
    private var waiting = false
    private var boundary: Long? = null
    private var more = false
    private var scheduled = false

    fun start(previous: Long?, maximum: Long) {
        position = previous ?: maximum
        if (previous == null) save(position) else fetch()
    }

    private fun fetch() {
        waiting = true
        request(position)
    }

    fun live(reply: Reply) {
        if (reply.cursor <= position) return
        pending.putIfAbsent(reply.cursor, reply)
        drain()
    }

    fun page(items: List<Reply>, through: Long, hasMore: Boolean) {
        require(waiting && through >= position && (!hasMore || through > position))
        for (item in items) {
            require(item.cursor > position && item.cursor <= through)
            pending[item.cursor] = item
        }
        // A live event omitted from this range was already read on the server.
        val unread = items.mapTo(mutableSetOf()) { it.cursor }
        pending.headMap(through, true).keys.retainAll(unread)
        waiting = false
        boundary = through
        more = hasMore
        drain()
    }

    fun read(cursor: Long) {
        if (cursor > position) seen.add(cursor)
        cancel(cursor)
    }

    private fun advance(cursor: Long) {
        if (cursor <= position) return
        position = cursor
        seen.removeAll { it <= cursor }
        save(cursor)
    }

    private fun drain(minDelay: Long = 0) {
        if (waiting || scheduled) return
        val end = boundary
        if (end != null && (pending.isEmpty() || pending.firstKey() > end)) {
            advance(end)
            boundary = null
            if (more) return fetch()
        }
        val first = pending.firstEntry()?.value ?: return
        scheduled = true
        val ageMs = (System.nanoTime() - first.receivedAt) / 1_000_000
        later(maxOf(minDelay, 1500 - ageMs)) {
            val reply = checkNotNull(pending.pollFirstEntry()).value
            if (reply.cursor !in seen && reply.text.isNotBlank()) show(reply)
            advance(reply.cursor)
            scheduled = false
            // Pace a backlog so Android does not rate-limit notification updates.
            drain(350)
        }
    }
}
