package ru.scrtrbot.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SelectedAppTest {
    private val catalog = "org.example.catalog"
    private val other = "org.example.other"
    private val installed = mutableMapOf(catalog to "original")
    private val apps = ControlledApps(installed::get)

    @Test fun resolvesOnlyTheRequestedPackageIncludingLaterInstallations() {
        assertNull(apps.pin(other))
        assertNull(apps.pin(catalog))
    }

    @Test fun resolvesNewPackageAfterGrant() {
        assertNull(apps.pin(other))
        installed[other] = "new"
        assertEquals("new", apps.pin(other))
        assertFalse(apps.canLeave(other))
    }

    @Test fun lookupAloneDoesNotGrantPermissionToLeaveTheSource() {
        assertEquals("original", apps.pin(catalog))
        assertFalse(apps.canLeave(catalog))
        apps.verified(catalog)
        assertTrue(apps.canLeave(catalog))
        installed[other] = "another"
        assertFalse(apps.canLeave(other))
        assertNull(apps.pin(other))
    }

    @Test fun replacementCannotBecomeTargetOrSourceUntilNewConsent() {
        apps.pin(catalog)
        apps.verified(catalog)
        installed.remove(catalog)
        assertNull(apps.pin(catalog))
        assertFalse(apps.canLeave(catalog))
        installed[catalog] = "replacement"
        assertFalse(apps.canLeave(catalog))
        assertNull(apps.pin(catalog))
        assertNull(apps.pin(catalog))
        val next = ControlledApps(installed::get)
        assertEquals("replacement", next.pin(catalog))
        assertFalse(next.canLeave(catalog))
    }
}
