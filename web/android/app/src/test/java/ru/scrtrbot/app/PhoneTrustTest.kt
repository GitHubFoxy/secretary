package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PhoneTrustTest {
    @get:Rule val folder = TemporaryFolder()
    private val app = TrustedPackage("sample.catalog", "ab".repeat(32), 123)
    private val grant = PhoneTrust("https://lab.invalid", "10".repeat(32), false, 3, listOf(app))

    @Test fun restartRetainsOnlyExplicitChoiceUntilForget() {
        val dir = folder.newFolder()
        val store = PhoneTrustStore(dir)
        assertNull(store.load())
        assertTrue(store.save(grant))
        assertEquals(grant, PhoneTrustStore(dir).load())
        assertNull(PhoneTrustStore(folder.newFolder()).load())
        assertTrue(store.forget())
        assertFalse(store.remembered())
        assertNull(PhoneTrustStore(dir).load())
    }

    @Test fun allAppsDoesNotInheritPackagesOrUpgradeLocalConsent() {
        val store = PhoneTrustStore(folder.newFolder())
        val remote = grant.copy(protocol = 4, apps = emptyList(), remote = true)
        assertTrue(store.save(remote))
        assertEquals(remote, store.load())
        assertTrue(store.save(grant))
        assertEquals(grant, store.load())
    }

    @Test fun hostAndAuthorizationAreBothRequired() {
        assertTrue(grant.matches(grant.host, grant.scope) { app })
        assertFalse(grant.matches(grant.host + ".invalid", grant.scope) { app })
        assertFalse(grant.matches(grant.host, "20".repeat(32)) { app })
    }

    @Test fun missingOrReplacedPackageInvalidatesWholeChoice() {
        val two = grant.copy(apps = listOf(app, app.copy(pkg = "sample.other")))
        assertFalse(two.matches(grant.host, grant.scope) { if (it == app.pkg) app else null })
        assertFalse(grant.matches(grant.host, grant.scope) { app.copy(updated = 124) })
        assertFalse(grant.matches(grant.host, grant.scope) { app.copy(signer = "ff".repeat(32)) })
    }

    @Test fun unsupportedModesAndInvalidDigestsFailClosed() {
        assertTrue(runCatching { grant.copy(protocol = 2) }.isFailure)
        assertTrue(runCatching { grant.copy(protocol = 4) }.isFailure)
        assertTrue(runCatching { grant.copy(apps = emptyList()) }.isFailure)
        assertTrue(runCatching { grant.copy(scope = "g".repeat(64)) }.isFailure)
        assertTrue(runCatching { grant.copy(scope = "a".repeat(63)) }.isFailure)
    }

    @Test fun failedDeleteRevokesBeforeUnlinkAndOnlyFreshConsentCanRestore() {
        val dir = folder.newFolder()
        val store = PhoneTrustStore(dir) { false }
        assertTrue(store.save(grant))
        val file = dir.listFiles()!!.single()
        val original = file.readBytes()
        assertFalse(store.forget())
        assertTrue(store.remembered())
        assertEquals(0L, file.length())
        assertNull(PhoneTrustStore(dir).load())
        // Simulate process restart with stale bytes and no in-memory denial.
        file.writeBytes(original)
        val restartedDir = folder.newFolder()
        dir.copyRecursively(restartedDir, overwrite = true)
        val restarted = PhoneTrustStore(restartedDir)
        assertNull(restarted.load())
        val fresh = grant.copy(scope = "bb".repeat(32))
        assertTrue(restarted.save(fresh))
        assertEquals(fresh, restarted.load())
    }

    @Test fun interruptedWriteDoesNotRestore() {
        val dir = folder.newFolder()
        val store = PhoneTrustStore(dir)
        assertTrue(store.save(grant))
        val file = dir.listFiles()!!.single()
        file.writeBytes(file.readBytes().dropLast(1).toByteArray())
        assertNull(store.load())
        assertFalse(file.exists())
    }
}
