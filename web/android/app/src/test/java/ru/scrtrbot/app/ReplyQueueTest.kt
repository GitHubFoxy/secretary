package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class ReplyQueueTest {
    private val saved = mutableListOf<Long>()
    private val requests = mutableListOf<Long>()
    private val timers = ArrayDeque<() -> Unit>()
    private val shown = mutableListOf<Long>()
    private val cancelled = mutableListOf<Long>()
    private val queue = newQueue()

    private fun newQueue() = ReplyQueue(
        { saved.add(it) }, { requests.add(it) }, { _, task -> timers.add(task) },
        { shown.add(it.cursor) }, { cancelled.add(it) }
    )

    private fun flush() {
        while (timers.isNotEmpty()) timers.removeFirst()()
    }

    @Test fun firstHelloSkipsHistoryAndCommitsOnlyAfterDelivery() {
        queue.start(null, 10)
        queue.live(Reply(10, "old"))
        repeat(2) { queue.live(Reply(11, "new")) }
        assertEquals(listOf(10L), saved)
        assertTrue(requests.isEmpty())
        flush()
        queue.live(Reply(11, "duplicate"))
        flush()
        assertEquals(listOf(11L), shown)
        assertEquals(listOf(10L, 11L), saved)
    }

    @Test fun liveCannotJumpOverPagesOrDuplicateHistory() {
        queue.start(0, 7)
        queue.live(Reply(9, "live"))
        queue.live(Reply(6, "also in history"))
        flush()
        assertTrue(saved.isEmpty())
        queue.page(listOf(Reply(2, "first")), 4, true)
        assertEquals(listOf(0L), requests)
        flush()
        assertEquals(listOf(0L, 4L), requests)
        assertEquals(listOf(2L), shown)
        queue.page(listOf(Reply(6, "second")), 7, false)
        flush()
        assertEquals(listOf(2L, 6L, 9L), shown)
        assertEquals(listOf(2L, 4L, 6L, 7L, 9L), saved)
    }

    @Test fun seenBeforePageDuringGraceAndAfterPosting() {
        queue.start(1, 3)
        queue.read(2)
        queue.page(listOf(Reply(2, "a"), Reply(3, "b")), 3, false)
        queue.live(Reply(4, "c"))
        queue.read(3)
        flush()
        queue.read(4)
        assertEquals(listOf(4L), shown)
        assertEquals(listOf(2L, 3L, 4L), cancelled)
        assertEquals(4L, saved.last())
    }

    @Test fun interruptionMidPageResumesAtLastProcessedReply() {
        queue.start(1, 4)
        queue.page(listOf(Reply(2, "a"), Reply(3, "b")), 4, true)
        timers.removeFirst()()
        assertEquals(listOf(2L), saved)
        timers.clear()
        val next = newQueue()
        next.start(saved.last(), 5)
        assertEquals(listOf(1L, 2L), requests)
        next.live(Reply(5, "new"))
        next.page(listOf(Reply(3, "b")), 4, false)
        flush()
        assertEquals(listOf(2L, 3L, 5L), shown)
    }

    @Test fun emptyPageSkipsReadLiveAndAdvances() {
        queue.start(5, 6)
        queue.live(Reply(7, "already read"))
        queue.page(emptyList(), 7, false)
        flush()
        assertTrue(shown.isEmpty())
        assertEquals(listOf(7L), saved)
    }

    @Test fun clickRequiresCurrentScopeAndCanonicalPositiveCursor() {
        assertEquals("/?secretary&reply=4294967297", replyPath("reply.a.4294967297", "a"))
        assertEquals("/?secretary", replyPath("reply.a.legacy-123", "a"))
        assertNull(replyPath("reply.a.1", "b"))
        for (id in listOf("0", "-1", "+1", "01", "1&url=x", "https://example.org", "9223372036854775808")) {
            assertNull(replyPath("reply.a.$id", "a"))
        }
    }
}
