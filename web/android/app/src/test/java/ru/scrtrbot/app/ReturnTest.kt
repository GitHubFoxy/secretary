package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class ReturnTest {
    @Test fun accuracyAndBoundaries() {
        assertEquals("wait_exit", initial(40f, 80f))
        assertEquals("unknown", initial(120f, 80f))
        assertEquals("unknown", initial(200f, 20f))
        assertEquals("armed", initial(201f, 20f))
        assertEquals("unknown", initial(201f, Float.NaN))
    }
    @Test fun onlyConfirmedReturnFires() {
        val home = Visit("wait_exit", 1)
        assertEquals("wait_exit", home.step("enter", "wait_exit", 2).step("dwell", "wait_exit", 3).phase)
        val away = home.step("exit", "armed", 4)
        assertEquals("armed", away.step("dwell", "wait_exit", 5).phase)
        val entry = away.step("enter", "wait_exit", 6)
        assertNotEquals("fired", entry.step("dwell", "unknown", 7).phase)
        assertNotEquals("fired", entry.step("dwell", "wait_exit", 6).phase)
        assertNotEquals("fired", entry.step("exit", "unknown", 7).step("dwell", "wait_exit", 8).phase)
        val fired = entry.step("dwell", "wait_exit", 9)
        assertEquals("fired", fired.phase)
        assertEquals(fired, fired.step("exit", "armed", 10))
    }
    @Test fun onlyConfirmedRadioInsideSpeedsUpEnter() {
        val armed = Visit("armed", 1)
        assertEquals("candidate", armed.step("enter", "wait_exit", 2, false).phase)
        assertEquals("candidate", armed.step("enter", "unknown", 2, true).phase)
        assertEquals("fired", armed.step("enter", "wait_exit", 2, true).phase)
        assertEquals("wait_exit", Visit("wait_exit", 1).step("enter", "wait_exit", 2, true).phase)
    }
    @Test fun exitRetryIsBoundToOneRegistrationAndMeasurement() {
        val retry = ExitCheck("first", 3, 10)
        assertTrue(retry.accepts("first", 3, 10, 11))
        assertFalse(retry.accepts("second", 3, 10, 11))
        assertFalse(retry.accepts("first", 4, 10, 11))
        assertFalse(retry.accepts("first", 3, 12, 13))
        assertFalse(retry.accepts("first", 3, 10, 10))
    }

    @Test fun productionWaitsForDwellEvenWithSavedBindings() {
        var read = false
        assertFalse(radioMatch { read = true; true })
        assertFalse(read)
        assertTrue(radioMatch(enabled = true) { true })
    }

    @Test fun delayedBroadcastCannotRearmAFinishedRule() {
        for (phase in finished) {
            val closed = Visit(phase, 1)
            assertEquals(closed, closed.step("exit", "armed", 2)
                .step("enter", "wait_exit", 3).step("dwell", "wait_exit", 4))
        }
    }

    @Test fun outsideMeasurementInvalidatesAnEntryAttempt() {
        val away = Visit("armed", 1)
        val conflict = away.step("enter", "armed", 2)
        assertNotEquals("fired", conflict.step("dwell", "wait_exit", 3).phase)
        val candidate = away.step("enter", "unknown", 2)
        val outside = candidate.step("dwell", "armed", 3)
        assertNotEquals("fired", outside.step("dwell", "wait_exit", 4).phase)
    }

    @Test fun recoveredRegistrationCannotDeliverAReturnRetroactively() {
        for (old in listOf("armed", "candidate")) {
            val restored = Visit(registrationPhase(old, "wait_exit"), 100)
            assertEquals("missed", restored.phase)
            assertEquals(restored, restored.step("exit", "armed", 99))
            assertEquals("missed", restored.step("enter", "wait_exit", 101)
                .step("dwell", "wait_exit", 102).phase)
            assertEquals("fired", restored.step("exit", "armed", 103)
                .step("enter", "wait_exit", 104).step("dwell", "wait_exit", 105).phase)
        }
        assertEquals("unknown", registrationPhase("armed", "unknown"))
        assertEquals("armed", registrationPhase("wait_exit", "armed"))
    }
}
