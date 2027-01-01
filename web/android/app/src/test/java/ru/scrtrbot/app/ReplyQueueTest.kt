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

    @Test fun rejectedPostCannotLoseReplyOrAdvanceOverItsNeighbour() {
        val attempts = mutableListOf<Long>()
        val connection = ReplyQueue(
            { saved.add(it) }, { requests.add(it) }, { _, task -> timers.add(task) },
            { attempts.add(it.cursor); false }, { cancelled.add(it) }
        )
        val page = listOf(Reply(2, "a"), Reply(3, "b"))
        connection.start(1, 3)
        connection.page(page, 3, false)
        flush()
        connection.page(page, 3, false)
        flush()
        assertEquals(listOf(2L), attempts)
        assertTrue(saved.isEmpty())
        val next = newQueue()
        next.start(saved.lastOrNull() ?: 1L, 3)
        assertEquals(1L, requests.last())
    }

    @Test fun partialSnapshotCannotCancelCardBeyondThrough() {
        queue.start(1, 5, setOf(5L))
        queue.page(emptyList(), 3, false)
        assertTrue(cancelled.isEmpty())
    }

    @Test fun liveAheadOfVisibleWindowWaitsForCatchup() {
        queue.start(null, 1)
        queue.live(Reply(5, "a"))
        flush()
        queue.page(emptyList(), 3, false)
        flush()
        queue.page(listOf(Reply(5, "a")), 5, false)
        flush()
        assertEquals(listOf(5L), shown)
    }

    @Test fun reconnectChecksOnlyExistingCardsAndCatchesUpFromCheckpoint() {
        val checks = mutableListOf<Set<Long>>()
        val events = mutableListOf<Pair<Long, String>>()
        val connection = ReplyQueue(
            { saved.add(it) }, { requests.add(it) }, { _, task -> timers.add(task) },
            { shown.add(it.cursor) }, { cancelled.add(it) },
            { cursor, reason -> events.add(cursor to reason) }, { checks.add(it) }
        )
        connection.start(1000, 1003, setOf(1L, 1001L))
        assertEquals(listOf(setOf(1L, 1001L)), checks)
        assertEquals(listOf(1000L), requests)
        connection.read(1)
        val items = (1001L..1003L).map { Reply(it, "same") }
        connection.page(items, 1003, false)
        connection.live(items.last())
        connection.read(1002)
        flush()
        connection.page(items, 1003, false)
        flush()
        connection.page(items, 1003, false)
        flush()
        assertEquals(listOf(1003L), shown)
        assertEquals(setOf(1003L), checks.last())
        assertEquals(listOf(1L, 1002L), cancelled)
        assertEquals(listOf(1003L to "duplicate", 1002L to "suppressed"), events)
        assertEquals(1003L, saved.last())
    }

    @Test fun reconnectRetriesWindowEvenWithoutLiveBroadcast() {
        queue.start(1, 4)
        queue.page(emptyList(), 2, false)
        flush()
        assertEquals(listOf(1L, 2L), requests)
        queue.page(listOf(Reply(4, "offline")), 4, false)
        flush()
        queue.page(listOf(Reply(4, "offline")), 4, false)
        flush()
        assertEquals(listOf(4L), shown)
    }

    @Test fun restoredPermissionRechecksDesktopReadAndDeliversOnlyRemainingReply() {
        var enabled = false
        val connection = ReplyQueue(
            { saved.add(it) }, { requests.add(it) }, { _, task -> timers.add(task) },
            { enabled && shown.add(it.cursor) }, { cancelled.add(it) }
        )
        val page = listOf(Reply(2, "a"), Reply(3, "b"))
        connection.start(1, 3)
        repeat(2) {
            connection.page(page, 3, false)
            flush()
        }
        assertTrue(saved.isEmpty())
        enabled = true
        connection.resume()
        flush()
        assertEquals(listOf(1L, 1L, 1L), requests)
        repeat(2) {
            connection.page(page.drop(1), 3, false)
            flush()
        }
        assertEquals(listOf(3L), shown)
        assertEquals(3L, saved.last())
    }

    @Test fun liveWhileDisabledSurvivesReadOfBlockedCardAndPartialCatchup() {
        var enabled = false
        val connection = ReplyQueue(
            { saved.add(it) }, { requests.add(it) }, { _, task -> timers.add(task) },
            { enabled && shown.add(it.cursor) }, { cancelled.add(it) }
        )
        connection.start(1, 2)
        repeat(2) {
            connection.page(listOf(Reply(2, "blocked")), 2, false)
            flush()
        }
        connection.live(Reply(5, "new"))
        connection.read(2)
        flush()
        connection.page(emptyList(), 3, false)
        flush()
        assertEquals(3L, requests.last())
        enabled = true
        repeat(2) {
            connection.page(listOf(Reply(5, "new")), 5, false)
            flush()
        }
        assertEquals(listOf(5L), shown)
        assertEquals(5L, saved.last())
    }

    @Test fun otherThreadCannotSuppressOrCancelSecretaryReply() {
        queue.start(0, 1)
        queue.read(1, 3)
        queue.page(listOf(Reply(1, "main")), 1, false)
        flush()
        queue.page(listOf(Reply(1, "main")), 1, false)
        flush()
        assertEquals(listOf(1L), shown)
        queue.read(1, 3)
        assertTrue(cancelled.isEmpty())
        queue.read(1, 1)
        assertEquals(listOf(1L), cancelled)
    }

    @Test fun firstHelloSkipsHistoryAndCommitsOnlyAfterDelivery() {
        queue.start(null, 10)
        queue.live(Reply(10, "old"))
        repeat(2) { queue.live(Reply(11, "new")) }
        assertEquals(listOf(10L), saved)
        assertTrue(requests.isEmpty())
        flush()
        queue.page(listOf(Reply(11, "new")), 11, false)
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
        queue.page(listOf(Reply(2, "first")), 4, true)
        flush()
        assertEquals(listOf(0L, 0L, 1L), requests)
        assertEquals(listOf(2L), shown)
        queue.page(listOf(Reply(2, "first"), Reply(6, "second")), 7, false)
        flush()
        queue.page(listOf(Reply(6, "second")), 7, false)
        flush()
        queue.page(listOf(Reply(6, "second"), Reply(9, "live")), 9, false)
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
        queue.page(listOf(Reply(3, "stale"), Reply(4, "c")), 4, false)
        flush()
        queue.page(listOf(Reply(4, "c")), 4, false)
        flush()
        queue.read(4)
        assertEquals(listOf(4L), shown)
        assertEquals(listOf(2L, 3L, 4L), cancelled)
        assertEquals(4L, saved.last())
    }

    @Test fun interruptionMidPageResumesAtLastProcessedReply() {
        queue.start(1, 4)
        queue.page(listOf(Reply(2, "a"), Reply(3, "b")), 4, true)
        flush()
        queue.page(listOf(Reply(2, "a"), Reply(3, "b")), 4, true)
        timers.removeFirst()()
        assertEquals(listOf(2L), saved)
        timers.clear()
        val next = newQueue()
        next.start(saved.last(), 5)
        assertEquals(listOf(1L, 1L, 2L), requests)
        next.live(Reply(5, "new"))
        next.page(listOf(Reply(3, "b")), 4, false)
        flush()
        next.page(listOf(Reply(3, "b")), 4, false)
        flush()
        next.page(listOf(Reply(3, "b"), Reply(5, "new")), 5, false)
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

    @Test fun rollbackReplacesSavedCursorWithoutRequestingFutureHistory() {
        val restored = target.confirm(target.address, db, 4)
        assertNotEquals(target.scope, restored.scope)
        assertNull(restored.path("reply.a.2"))
        queue.start(restored.resumeFrom, 4)
        assertTrue(requests.isEmpty())
        assertEquals(listOf(4L), saved)
        queue.live(Reply(5, "new"))
        flush()
        queue.page(listOf(Reply(5, "new")), 5, false)
        flush()
        assertEquals(listOf(5L), shown)
    }

    @Test fun reconnectChecksActiveCardsBeforeSavedCursor() {
        queue.start(target.confirm(target.address, db, 15).resumeFrom, 15, setOf(2L, 4L, 10L))
        assertEquals(listOf(1L), requests)
        queue.page(listOf(Reply(2, "still unread")), 6, true)
        assertEquals(listOf(4L), cancelled)
        assertEquals(listOf(1L, 6L), requests)
        queue.page(listOf(Reply(14, "new")), 15, false)
        flush()
        queue.page(listOf(Reply(14, "new")), 15, false)
        flush()
        assertEquals(listOf(4L, 10L), cancelled)
        assertEquals(listOf(14L), shown)
        assertEquals(listOf(14L, 15L), saved)
    }

    @Test fun missedReadDuringGraceIsCheckedBeforePosting() {
        queue.start(null, 1)
        queue.live(Reply(2, "read on desktop"))
        flush()
        assertTrue(shown.isEmpty())
        assertEquals(listOf(1L), requests)
        queue.page(emptyList(), 2, false)
        assertEquals(2L, saved.last())
    }

    @Test fun reconnectDoesNotRepostCardAheadOfSavedCursor() {
        queue.start(1, 3, setOf(2L, 3L))
        queue.page(listOf(Reply(2, "already posted")), 3, false)
        flush()
        assertTrue(shown.isEmpty())
        assertEquals(listOf(3L), cancelled)
        assertEquals(3L, saved.last())
    }

    @Test fun queuedReadWinsAfterVerificationAndLaterReadOnlyCancelsItsCard() {
        queue.start(null, 1)
        queue.live(Reply(3, "second"))
        flush()
        val replies = listOf(Reply(2, "first"), Reply(3, "second"))
        queue.page(replies, 3, false)
        flush()
        queue.page(replies, 3, false)
        queue.read(2)
        flush()
        queue.page(listOf(Reply(3, "second")), 3, false)
        flush()
        assertEquals(listOf(3L), shown)
        assertEquals(listOf(2L), cancelled)
        queue.read(3)
        assertEquals(listOf(2L, 3L), cancelled)
    }

    @Test fun missedReadAtPostingIsReconciledWithoutAnotherLiveEvent() {
        queue.start(null, 1)
        queue.live(Reply(2, "answer"))
        flush()
        queue.page(listOf(Reply(2, "answer")), 2, false)
        flush()
        assertEquals(listOf(2L), shown)
        assertEquals(listOf(1L, 1L), requests)
        queue.page(emptyList(), 2, false)
        flush()
        assertEquals(listOf(2L), cancelled)
        assertEquals(2, requests.size)
    }

    @Test fun multiplePagesWithSelectiveReadsAndReconnect() {
        val unread = (1L..32L).toMutableSet()
        var answered = 0
        fun sync(connection: ReplyQueue) {
            repeat(100) {
                flush()
                if (answered == requests.size) return
                val after = requests[answered++]
                val remaining = unread.filter { it > after }
                val items = remaining.take(10).map { Reply(it, "same text") }
                val more = remaining.size > items.size
                connection.page(items, if (more) items.last().cursor else 32L, more)
            }
            fail("Queue did not settle")
        }

        queue.start(0, 32)
        queue.live(Reply(32, "same text"))
        for (cursor in listOf(1L, 4L, 16L, 31L)) {
            unread.remove(cursor)
            queue.read(cursor)
        }
        sync(queue)
        assertEquals(unread.toList(), shown)
        assertEquals(32L, saved.last())

        val offlineReads = setOf(2L, 15L, 32L)
        unread.removeAll(offlineReads)
        val next = newQueue()
        next.start(saved.last(), 32, shown.toSet())
        sync(next)
        assertEquals(offlineReads, cancelled.takeLast(3).toSet())
        assertEquals(unread.toList(), shown.filterNot { it in cancelled })
    }

    private val db = "e77a848b-4dd7-4a32-836d-39236ee42d13"
    private val target = ReplyTarget("https://example.org", "a", db, 12)

    @Test fun lockedClickWaitsForUnlockAndChecksTargetAgain() {
        val click = ReplyClick()
        click.action = "reply.a.123"
        assertNull(click.consume(target, false))
        assertEquals("/?secretary&reply=123&replyHost=$db", click.consume(target, true))
        click.action = "reply.a.123"
        assertNull(click.consume(target, false))
        assertNull(click.consume(target.confirm("https://other.example", db, 123), true))
        assertNull(click.consume(target, true))
    }

    @Test fun coldClickWaitsForHello() {
        val click = ReplyClick()
        click.action = "reply.a.123"
        assertNull(click.consume(null, true))
        assertEquals("/?secretary&reply=123&replyHost=$db", click.consume(target, true))
        assertNull(click.consume(target, true))
    }

    @Test fun changedDatabaseAtSameAddressDiscardsPendingClick() {
        val click = ReplyClick()
        click.action = "reply.a.123"
        assertNull(click.consume(null, true))
        assertNull(click.consume(target.confirm(target.address, "c440a109-b7d7-4403-a6df-39236ee42d13", 123), true))
        assertNull(click.consume(target, true))
    }

    @Test fun clickRequiresCurrentScopeAndCanonicalPositiveCursor() {
        assertEquals("/?secretary&reply=4294967297&replyHost=$db", target.path("reply.a.4294967297"))
        assertEquals("/?secretary", target.path("reply.a.legacy-123"))
        assertNull(target.path("reply.b.1"))
        assertNull(ReplyTarget(target.address, "a", "$db&x=1").path("reply.a.1"))
        for (id in listOf("0", "-1", "+1", "01", "1&url=x", "https://example.org", "9223372036854775808")) {
            assertNull(target.path("reply.a.$id"))
        }
    }
}
