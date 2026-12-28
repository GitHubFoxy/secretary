package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class PowerCallTest {
    private val request = PowerCall()
    private val host = "https://host.invalid"

    @Test fun onlyIssuedActionCanStartOnce() {
        val action = request.issue(host, 100)
        assertFalse(request.take(request.pendingId, host, 101))
        assertFalse(request.accept(null, host, 102))
        assertFalse(request.accept("ru.scrtrbot.app.POWER.fake", host, 103))
        assertTrue(request.accept(action, host, 104))
        assertFalse(request.accept(action, host, 105))
        assertTrue(request.take(request.pendingId, host, 106))
        assertFalse(request.take(request.pendingId, host, 107))
        assertFalse(request.accept(action, host, 108))
        assertFalse(PowerCall().accept(action, host, 109))
    }

    @Test fun newerRequestSupersedesOldAndOnlyUndeliveredCanTimeOut() {
        val previous = request.issue(host, 0)
        val current = request.issue(host, 1)
        assertFalse(request.undelivered(previous))
        assertTrue(request.undelivered(current))
        assertFalse(request.accept(previous, host, 2))
        assertTrue(request.accept(current, host, 3))
        assertFalse(request.undelivered(current))
        request.cancel()
        assertFalse(request.take(request.pendingId, host, 4))
    }

    @Test fun delayedTakeCannotConsumeAnotherInvocation() {
        val first = request.issue(host, 0)
        assertTrue(request.accept(first, host, 1))
        val next = request.issue(host, 2)
        assertTrue(request.accept(next, host, 3))
        assertFalse(request.take(first, host, 4))
        assertFalse(request.take(null, host, 5))
        assertEquals(next, request.pendingId)
        assertTrue(request.take(next, host, 6))
    }

    @Test fun noDeferredCallAfterLockHostChangeOrTimeout() {
        for (target in listOf(null, "https://another.invalid")) {
            assertFalse(request.accept(request.issue(host, 0), target, 1))
            assertTrue(request.accept(request.issue(host, 1), host, 2))
            assertFalse(request.take(request.pendingId, target, 3))
            assertFalse(request.take(request.pendingId, host, 4))
        }
        assertFalse(request.accept(request.issue(host, 0), host, 15000))
        assertTrue(request.accept(request.issue(host, 1), host, 2))
        assertFalse(request.take(request.pendingId, host, 15001))
    }

    @Test fun assistantLaunchForwardsOnceAndCoalescesUntilWebTakesIt() {
        val action = request.begin(host, 0)!!
        assertNull(request.begin(host, 1))
        assertFalse(request.forward("forged", host, 2, true))
        assertTrue(request.forward(action, host, 3, true))
        assertFalse(request.forward(action, host, 4, true))
        assertNull(request.begin(host, 5))
        assertTrue(request.accept(action, host, 6))
        assertFalse(request.expireUndelivered(action))
        assertNull(request.begin(host, 7))
        assertTrue(request.take(action, host, 8))
        assertFalse(request.forward(action, host, 9, true))
        val next = request.begin(host, 10)!!
        assertNotEquals(action, next)
        assertFalse(request.expireUndelivered(action))
        assertTrue(request.accept(next, host, 11))
        assertTrue(request.take(next, host, 12))
    }

    @Test fun lockOrHostChangeDuringLaunchCannotBeReplayed() {
        for ((target, unlocked) in listOf(host to false, "https://other.invalid" to true)) {
            val action = request.begin(host, 0)!!
            assertFalse(request.forward(action, target, 1, unlocked))
            assertFalse(request.forward(action, host, 2, true))
            assertFalse(request.accept(action, host, 3))
        }
        val action = request.begin(host, 4)!!
        assertTrue(request.forward(action, host, 5, true))
        assertFalse(request.accept(action, null, 6))
        assertFalse(request.take(action, host, 7))
    }

    @Test fun timeoutAndProcessDeathInvalidateTheAssistantIntent() {
        val action = request.begin(host, 0)!!
        assertFalse(PowerCall().forward(action, host, 1, true))
        assertTrue(request.expireUndelivered(action))
        assertFalse(request.expireUndelivered(action))
        assertFalse(request.forward(action, host, 5001, true))
        val late = request.begin(host, 6000)!!
        assertFalse(request.forward(late, host, 21000, true))
        assertFalse(request.accept(late, host, 21001))
    }

    @Test fun coldStartRecognizesInitialIntentDeliveredByCapacitorOnlyOnce() {
        assertFalse(request.alreadyAccepted(null))
        val action = request.begin(host, 0)!!
        assertFalse(request.alreadyAccepted(action))
        assertTrue(request.accept(action, host, 1))
        assertTrue(request.alreadyAccepted(action))
        assertFalse(request.alreadyAccepted("other"))
        assertFalse(request.accept(action, host, 2))
        assertTrue(request.take(action, host, 3))
        assertFalse(request.alreadyAccepted(action))
        assertFalse(request.take(action, host, 4))
    }

    @Test fun setupLaunchCannotAuthorizeAMicrophone() {
        val action = request.begin(null, 0)!!
        assertTrue(request.forward(action, null, 1, true))
        assertFalse(request.accept(action, null, 2))
        assertFalse(request.accept(action, host, 3))
        assertNull(request.pendingId)
    }
}
