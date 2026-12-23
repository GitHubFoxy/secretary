package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class GeoPolicyTest {
    @Test fun revisionsDoNotRearmDeliveredOrCancelledRules() {
        assertEquals("armed", reconcile("armed", "active", "pending", true))
        assertEquals("cancelled", reconcile("armed", "cancel", "pending", true))
        assertEquals("cancelled", reconcile("cancelled", "active", "pending", true))
        assertEquals("posted", reconcile("posted", "active", "pending", true))
        assertEquals("posted", reconcile("", "active", "posted", false))
        assertEquals("pending", reconcile("armed", "active", "pending", false))
        assertEquals("forgotten", reconcile("posted", "forget", "posted", true))
    }

    @Test fun serverRetiresDeliveredRuleWithoutCancellingNotification() {
        for (phase in listOf("fired", "posted", "uncertain", "done")) {
            assertEquals(phase, reconcile(phase, "complete", "pending", true))
            assertEquals(phase, reconcile("", "complete", phase, true))
        }
    }

    @Test fun explicitCancelWinsBeforePostingOnly() {
        assertEquals("cancelled", reconcile("fired", "cancel", "fired", true))
        assertEquals("cancelled", reconcile("armed", "cancel", "fired", true))
        for (phase in listOf("posted", "uncertain", "done")) {
            assertEquals(phase, reconcile(phase, "cancel", "fired", true))
            assertEquals(phase, reconcile("fired", "cancel", phase, true))
        }
    }
    @Test fun startupDoesNotEraseOfflineOrChangeAWorkingRegistration() {
        assertEquals(Startup.REVOKE, startup(401, true))
        assertEquals(Startup.KEEP, startup(null, true))
        assertEquals(Startup.KEEP, startup(200, true))
        assertEquals(Startup.REPAIR, startup(null, false))
    }

    @Test fun staleScreenCannotCancelOrRedeliver() {
        assertFalse(canEdit("armed", "posted"))
        assertFalse(canEdit("uncertain", "done"))
        assertTrue(canEdit("uncertain", "uncertain"))
        assertTrue(canEdit("armed", "armed"))
    }

    @Test fun forgetWaitsForEveryOutstandingRemoval() {
        val pending = mapOf("old" to "a", "new" to "a", "other" to "b")
        assertFalse(removed("a", pending, emptySet()))
        assertFalse(removed("a", pending, setOf("old")))
        assertTrue(removed("a", pending, setOf("old", "new")))
    }

    @Test fun officeBelongsOnlyToItsRule() {
        assertNotEquals(placeKey("home", "a"), placeKey("office", "a"))
        assertNotEquals(placeKey("office", "a"), placeKey("office", "b"))
        assertEquals(placeKey("home", "a"), placeKey("home", "b"))
    }

    @Test fun onlyAnExplicitRecoveryMayRetryAnUncertainDelivery() {
        assertFalse(shouldNotify("uncertain", "complete"))
        assertTrue(shouldNotify("uncertain", "complete", manual = true))
        assertFalse(shouldNotify("uncertain", "cancel", manual = true))
        assertFalse(shouldNotify("posted", "complete", manual = true))
        assertTrue(shouldNotify("fired", "complete"))
        assertFalse(shouldNotify("fired", "cancel"))
    }
}
