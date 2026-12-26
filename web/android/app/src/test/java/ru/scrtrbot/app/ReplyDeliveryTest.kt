package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class ReplyDeliveryTest {
    private val active = mutableSetOf<Long>()
    private val events = mutableListOf<Pair<Long, String>>()
    private val timers = ArrayDeque<() -> Unit>()
    private val reply = Reply(4294967297L, "private")
    private var enabled = true
    private var fail = false
    private val delivery = ReplyDelivery(
        enabled = { enabled }, active = { it in active },
        post = {
            if (fail) throw SecurityException()
            check(active.add(it.cursor))
        },
        remove = {
            if (fail) throw SecurityException()
            active.remove(it)
        },
        later = { timers.add(it) },
        diagnostic = { cursor, reason -> events.add(cursor to reason) }
    )

    @Test fun onlyVersionOneEnablesDiagnosticsAndBatchedStateChecks() {
        for (version in listOf(null, 0, true, "1", 2)) {
            assertNull(NotificationProtocol.negotiate("db", version))
        }
        val protocol = NotificationProtocol.negotiate("db", 1)!!
        val batches = mutableListOf<List<Long>>()
        val checkCards = protocol.states { batches.add(it) }
        val cards = (1L..257L).toSet()
        checkCards(cards)
        assertEquals(listOf(128, 128, 1), batches.map { it.size })
        assertEquals(cards.toList(), batches.flatten())
    }

    @Test fun disabledAndFailedAreRetryableAndNeverReportedAsShown() {
        enabled = false
        assertFalse(delivery.show(reply))
        enabled = true
        fail = true
        assertFalse(delivery.show(reply))
        assertTrue(active.isEmpty())
        assertTrue(timers.isEmpty())
        assertEquals(listOf(reply.cursor to "disabled", reply.cursor to "failed"), events)
    }

    @Test fun onlyConfirmedChangesAreReportedWithoutContents() {
        assertTrue(delivery.show(reply))
        assertTrue(events.isEmpty())
        timers.removeFirst()()
        assertTrue(delivery.show(reply))
        delivery.cancel(2)
        delivery.cancel(reply.cursor)
        assertEquals(listOf("shown", "duplicate"), events.map { it.second })
        timers.removeFirst()()
        assertEquals(reply.cursor to "closed", events.last())
        assertEquals(mapOf("type" to "notificationDiagnostic", "cursor" to reply.cursor,
            "id" to 1, "replyHost" to "db", "device" to "android", "reason" to "closed"),
            NotificationProtocol.negotiate("db", 1)!!.diagnostic(reply.cursor, events.last().second))
    }

    @Test fun failedWithdrawalRequiresReconciliationAndDoesNotClaimClosed() {
        active.add(reply.cursor)
        fail = true
        assertFalse(delivery.cancel(reply.cursor))
        assertEquals(listOf(reply.cursor to "failed"), events)
        fail = false
        assertTrue(delivery.cancel(reply.cursor))
        timers.removeFirst()()
        assertEquals(reply.cursor to "closed", events.last())
    }

    @Test fun uncertainResultsNeverProducePositiveDiagnostics() {
        delivery.show(reply)
        active.clear()
        timers.removeFirst()()
        active.add(reply.cursor)
        delivery.cancel(reply.cursor)
        active.add(reply.cursor)
        timers.removeFirst()()
        assertTrue(events.isEmpty())
    }
}
