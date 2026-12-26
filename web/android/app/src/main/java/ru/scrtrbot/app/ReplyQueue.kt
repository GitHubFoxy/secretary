package ru.scrtrbot.app

import java.util.TreeMap
import java.util.UUID

internal data class Reply(val cursor: Long, val text: String, val receivedAt: Long = System.nanoTime())

internal fun replyCursor(action: String?, scope: String): Long? {
    val prefix = "reply.$scope."
    if (scope.isEmpty() || action == null || !action.startsWith(prefix)) return null
    val id = action.removePrefix(prefix)
    return id.toLongOrNull()?.takeIf { it > 0 && id == it.toString() }
}

internal class ReplyTarget(
    val address: String,
    val scope: String,
    private val db: String,
    val resumeFrom: Long? = null
) {
    fun confirm(host: String, replyHost: String, maximum: Long): ReplyTarget {
        val rollback = maximum >= 0 && resumeFrom != null && resumeFrom > maximum
        if (scope.isNotEmpty() && address == host && db == replyHost && !rollback) return this
        return ReplyTarget(host, UUID.randomUUID().toString(), replyHost)
    }

    fun path(action: String): String? {
        if (action.startsWith("reply.$scope.legacy-")) return "/?secretary"
        val cursor = replyCursor(action, scope) ?: return null
        if (!db.matches(Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"))) return null
        return "/?secretary&reply=$cursor&replyHost=$db"
    }
}

internal class ReplyClick {
    var action: String? = null

    fun consume(target: ReplyTarget?, unlocked: Boolean): String? {
        val click = action ?: return null
        if (target == null || !unlocked) return null
        action = null
        return target.path(click)
    }
}

// One queue per socket. Live events may arrive before the first page or between pages.
internal class ReplyQueue(
    private val save: (Long) -> Unit,
    private val request: (Long) -> Unit,
    private val later: (Long, () -> Unit) -> Unit,
    private val show: (Reply) -> Boolean,
    private val cancel: (Long) -> Unit,
    private val diagnostic: (Long, String) -> Unit = { _, _ -> },
    private val states: ((Set<Long>) -> Unit)? = null
) {
    private val pending = TreeMap<Long, Reply>()
    private val suppressed = mutableSetOf<Long>()
    private var position = 0L
    private val active = mutableSetOf<Long>()
    private var after = 0L
    private var waiting = false
    private var checking: Long? = null
    private var scheduled = false
    var blocked = false
        private set
    private var catchUpTo = 0L

    fun resume() {
        if (!blocked) return
        blocked = false
        drain()
    }

    fun start(previous: Long?, maximum: Long, cards: Set<Long> = emptySet()) {
        catchUpTo = maximum
        position = previous ?: maximum
        if (previous == null) {
            save(position)
            if (cards.isEmpty()) return
        }
        if (states == null) active.addAll(cards)
        else if (cards.isNotEmpty()) states.invoke(cards)
        // Android may have posted a card before the cursor reached disk.
        cards.filterTo(suppressed) { it > position }
        fetch(position)
    }

    private fun fetch(cursor: Long) {
        // Scan old cards without moving the delivery cursor backwards.
        after = minOf(cursor, active.minOrNull()?.minus(1) ?: cursor)
        waiting = true
        request(after)
    }

    fun live(reply: Reply) {
        if (reply.cursor <= position || reply.cursor in pending) {
            diagnostic(reply.cursor, "duplicate")
            return
        }
        if (blocked) {
            // While disabled, retain a watermark instead of all incoming message bodies.
            catchUpTo = maxOf(catchUpTo, reply.cursor)
            return
        }
        pending[reply.cursor] = reply
        drain()
    }

    fun page(items: List<Reply>, through: Long, hasMore: Boolean) {
        require(waiting && through >= after && (!hasMore || through > after))

        for (item in items) {
            require(item.cursor > after && item.cursor <= through)
            if (item.cursor > position && item.cursor !in suppressed) {
                pending.putIfAbsent(item.cursor, item)
            }
        }
        // A live event omitted from this range was already read on the server.
        val unread = items.mapTo(mutableSetOf()) { it.cursor }
        active.removeAll { cursor ->
            val covered = cursor <= through
            if (covered && cursor !in unread) cancel(cursor)
            covered
        }
        pending.headMap(through, true).keys.removeAll {
            if (it !in unread && it !in suppressed) diagnostic(it, "suppressed")
            it !in unread || it in suppressed
        }
        val candidate = checking
        checking = null
        waiting = false
        val first = pending.firstEntry()?.value
        if (first != null && first.cursor == candidate && first.cursor <= through) {
            // Let already queued replySeen and disconnect callbacks run first.
            scheduled = true
            later(0) {
                scheduled = false
                if (first.cursor !in suppressed) {
                    if (!show(first)) {
                        catchUpTo = maxOf(catchUpTo, through, pending.lastKey())
                        pending.tailMap(first.cursor, false).clear()
                        blocked = true
                        return@later
                    }
                    // Reconcile a read that raced the last snapshot and notification.
                    if (states != null) states.invoke(setOf(first.cursor)) else active.add(first.cursor)
                }
                advance(first.cursor)
                finishPage(through, hasMore, 350)
            }
        } else {
            finishPage(through, hasMore, if (candidate != null && candidate > through) 750 else 0)
        }
    }

    private fun finishPage(through: Long, hasMore: Boolean, minDelay: Long) {
        if (pending.isEmpty() || pending.firstKey() > through) {
            advance(through)
            if (hasMore) return fetch(through)
        }
        drain(minDelay)
    }

    fun read(cursor: Long, sessionId: Long = 1L) {
        if (sessionId != 1L || cursor <= 0L) return
        if (cursor > position && suppressed.add(cursor) && cursor in pending) diagnostic(cursor, "suppressed")
        active.remove(cursor)
        cancel(cursor)
        if (blocked && cursor == pending.firstKey()) resume()
    }

    private fun advance(cursor: Long) {
        if (cursor <= position) return
        position = cursor
        pending.headMap(cursor, true).clear()
        suppressed.removeAll { it <= cursor }
        save(cursor)
    }

    private fun drain(minDelay: Long = 0) {
        if (waiting || scheduled || blocked) return
        val first = pending.firstEntry()?.value
        if (first == null && active.isEmpty() && position >= catchUpTo) return
        scheduled = true
        // New Hosts apply their read window to both live and paged replies.
        val grace = if (first == null || states != null) 0L else 750 - (System.nanoTime() - first.receivedAt) / 1_000_000
        later(maxOf(minDelay, grace, if (first == null && position < catchUpTo) 750L else 0L)) {
            scheduled = false
            // A broadcast can lag behind a desktop read. Recheck from the committed
            // cursor so a delayed live event cannot jump over another unread reply.
            checking = first?.cursor
            fetch(position)
        }
    }
}
