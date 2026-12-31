package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

class TrustTurnsTest {
    @Test fun missingOrMalformedTurnCannotResetTarget() {
        val turns = TrustTurns("test")
        for (invalid in listOf(null, "", "1-1-1-1-1", "x".repeat(36))) {
            assertFalse(turns.accept(invalid) { fail() })
        }
    }

    @Test fun onlyFreshTurnReleasesPackageAndScreen() {
        val turns = TrustTurns("test")
        val first = UUID.randomUUID().toString()
        val second = UUID.randomUUID().toString()
        var apps = ControlledApps<String> { it }
        var screen: String? = null
        fun accept(turn: String) = turns.accept(turn) {
            apps = ControlledApps { it }
            screen = null
        }
        assertTrue(accept(first))
        assertEquals("a", apps.pin("a"))
        screen = "old"
        assertTrue(accept(first.uppercase()))
        assertEquals("old", screen)
        assertNull(apps.pin("b"))
        assertTrue(accept(second))
        assertNull(screen)
        assertEquals("b", apps.pin("b"))
        screen = "new"
        assertFalse(accept(first))
        assertFalse(accept(first.uppercase()))
        assertEquals("new", screen)
        assertNull(apps.pin("a"))
        assertTrue(accept(second))
        assertEquals("b", apps.pin("b"))
    }

    @Test fun unseenRevocationCannotCancelAnotherTurnOrBeReplayed() {
        val turns = TrustTurns("token")
        val first = UUID.randomUUID().toString()
        val second = UUID.randomUUID().toString()
        assertTrue(turns.accept(first) {})
        assertFalse(turns.revoke("other", first))
        assertFalse(turns.revoke("token", "bad"))
        assertTrue(turns.revoke("token", second.uppercase()))
        assertFalse(turns.accept(second) { fail() })
        assertTrue(turns.active(first))
        assertTrue(turns.revoke("token", first))
        assertTrue(turns.idle())
        assertFalse(turns.accept(first.uppercase()) { fail() })
        val third = UUID.randomUUID().toString()
        assertTrue(turns.accept(third) {})
        assertTrue(turns.revoke("token", first))
        assertTrue(turns.active(third))
    }

    @Test fun lateWorkerCannotActAfterRevocationOrTurnChange() {
        val turns = TrustTurns("token")
        val id = UUID.randomUUID().toString()
        assertTrue(turns.accept(id) {})
        val ready = java.util.concurrent.CountDownLatch(1)
        val resume = java.util.concurrent.CountDownLatch(1)
        val effect = java.util.concurrent.FutureTask<Boolean> {
            ready.countDown()
            resume.await()
            turns.active(id)
        }
        Thread(effect).start()
        ready.await()
        assertTrue(turns.revoke("token", id))
        assertTrue(turns.accept(UUID.randomUUID().toString()) {})
        resume.countDown()
        assertFalse(effect.get())
    }
}
