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
    @Test fun onlyOneValidSessionCookieCanStartSync() {
        val token = "secretary=" + "a".repeat(64)
        assertNull(geoCookie(null))
        assertNull(geoCookie("other=ok; secretary=bad"))
        assertNull(geoCookie("$token; $token"))
        assertEquals(token, geoCookie("other=ok; $token; unrelated=1"))
    }

    @Test fun onlyVerifiedProbeAllowsSendingAndOnlyVerifiedPostAppliesReceipts() {
        assertEquals(GeoReply.SEND, geoReply(true, true, 200, "a", "a", false))
        assertEquals(GeoReply.APPLY, geoReply(false, true, 200, "a", "a", false))
        for (probe in listOf(true, false)) {
            assertEquals(GeoReply.OFFLINE, geoReply(probe, true, 200, "a", "b", false))
            assertEquals(GeoReply.OFFLINE, geoReply(probe, true, 200, "a", null, false))
            assertEquals(GeoReply.OFFLINE, geoReply(probe, false, 200, "a", "a", false))
            assertEquals(GeoReply.OFFLINE, geoReply(probe, true, 409, "a", null, false))
            assertEquals(GeoReply.OFFLINE, geoReply(probe, true, null, "a", null, false))
        }
    }

    @Test fun onlyCurrentSessionRejectionCanClearOfflineQueue() {
        for (probe in listOf(true, false)) {
            assertEquals(GeoReply.REVOKED, geoReply(probe, true, 401, "a", null, true))
            assertEquals(GeoReply.OFFLINE, geoReply(probe, false, 401, "a", null, true))
            assertEquals(GeoReply.OFFLINE, geoReply(probe, true, 401, "a", null, false))
        }
    }

    @Test fun pauseIsReportedOncePerRevisionAndReason() {
        assertTrue(needsPauseEvent(2, "fine", 1, "fine"))
        assertFalse(needsPauseEvent(2, "fine", 2, "fine"))
        assertTrue(needsPauseEvent(2, "background", 2, "fine"))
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
