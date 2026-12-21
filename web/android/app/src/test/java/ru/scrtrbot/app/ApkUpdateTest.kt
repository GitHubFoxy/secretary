package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream

class ApkUpdateTest {
    private val host = "https://example.org"
    private val installed = ApkIdentity("app", 1L shl 32, "1", setOf("a", "b"))
    private val apk = installed.copy(code = installed.code + 1, name = "2")
    private val update = ApkUpdate(apk.code, "2", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", 3)

    @Test fun requiresConfiguredHttpsOrigin() {
        assertEquals("example.org", updateHost(host, "https://EXAMPLE.org:443/chat?q=1").host)
        for (page in listOf(null, "http://example.org", "$host:8443", "$host.evil", "$host@evil.org",
            "https://user@example.org", "file:///example.org", "about:blank")) {
            assertThrows(UpdateError::class.java) { updateHost(host, page) }
        }
        for (address in listOf(null, "http://localhost", "$host/path", "$host?q", "https://user@example.org")) {
            assertThrows(UpdateError::class.java) { updateHost(address, address) }
        }
    }

    @Test fun checksMetadataBeforeDownloading() {
        update.copy(size = 150L * 1024 * 1024)
        for (size in listOf(-1L, 0L, 150L * 1024 * 1024 + 1))
            assertThrows(UpdateError::class.java) { update.copy(size = size) }
        assertThrows(UpdateError::class.java) { update.copy(sha256 = "x".repeat(64)) }
        assertThrows(UpdateError::class.java) { update.copy(name = " ") }
        assertThrows(UpdateError::class.java) { update.copy(code = 0) }
    }

    @Test fun verifiesBytesEvenWithoutContentLength() {
        val output = ByteArrayOutputStream()
        update.download("abc".byteInputStream(), output)
        assertEquals("abc", output.toString())
        for (body in listOf("ab", "abd", "abcd")) {
            output.reset()
            assertThrows(UpdateError::class.java) { update.download(body.byteInputStream(), output) }
            assertTrue(output.size() <= update.size)
        }
    }

    @Test fun requiresExactlyCurrentSignersAndPackage() {
        update.verify(installed, apk.copy(signers = setOf("b", "a")))
        for (signers in listOf(emptySet(), setOf("a"), setOf("a", "b", "c"), setOf("a", "c")))
            assertThrows(UpdateError::class.java) { update.verify(installed, apk.copy(signers = signers)) }
        assertThrows(UpdateError::class.java) { update.verify(installed, apk.copy(id = "other")) }
        assertThrows(UpdateError::class.java) {
            update.verify(installed.copy(signers = emptySet()), apk.copy(signers = emptySet()))
        }
    }

    @Test fun requiresNewerLongCodeAndExactAdvertisedVersion() {
        for (code in listOf(apk.code, apk.code + 1))
            assertThrows(UpdateError::class.java) { update.verify(installed.copy(code = code), apk) }
        assertThrows(UpdateError::class.java) { update.verify(installed, apk.copy(code = apk.code + 1)) }
        assertThrows(UpdateError::class.java) { update.verify(installed, apk.copy(name = "3")) }
    }
}
