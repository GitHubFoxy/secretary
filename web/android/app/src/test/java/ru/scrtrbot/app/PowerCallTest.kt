package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class PowerCallTest {
    private val request = PowerCall()
    private val host = "https://host.invalid"

    @Test fun onlyIssuedActionCanStartOnce() {
        val action = request.issue(host, 100)
        assertFalse(request.take(host, 101))
        assertFalse(request.accept(null, host, 102))
        assertFalse(request.accept("ru.scrtrbot.app.POWER.fake", host, 103))
        assertTrue(request.accept(action, host, 104))
        assertFalse(request.accept(action, host, 105))
        assertTrue(request.take(host, 106))
        assertFalse(request.take(host, 107))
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
        assertFalse(request.take(host, 4))
    }

    @Test fun noDeferredCallAfterLockHostChangeOrTimeout() {
        for (target in listOf(null, "https://another.invalid")) {
            assertFalse(request.accept(request.issue(host, 0), target, 1))
            assertTrue(request.accept(request.issue(host, 1), host, 2))
            assertFalse(request.take(target, 3))
            assertFalse(request.take(host, 4))
        }
        assertFalse(request.accept(request.issue(host, 0), host, 15000))
        assertTrue(request.accept(request.issue(host, 1), host, 2))
        assertFalse(request.take(host, 15001))
    }
}
