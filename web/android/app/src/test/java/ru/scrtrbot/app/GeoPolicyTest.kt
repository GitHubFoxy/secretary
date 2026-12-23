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
            assertEquals(phase, reconcile(phase, "cancel", "pending", true))
            assertEquals(phase, reconcile("", "cancel", phase, true))
        }
    }
}
