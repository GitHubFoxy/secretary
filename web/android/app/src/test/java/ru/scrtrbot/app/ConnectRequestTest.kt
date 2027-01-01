package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class ConnectRequestTest {
    private val host = "https://connect.example"
    private val request = ConnectRequest("A".repeat(43), host, "Firefox (Linux)", "login", 90000)
    @Test fun canonicalAndBoundToExactOrigin() {
        assertTrue(request.valid(host, "$host/chat", false, 0))
        assertEquals("SecretaryConnect/v1\nlogin\n$host\nFirefox (Linux)\n${"A".repeat(43)}\n90000", request.bytes().decodeToString())
        assertFalse(request.valid(host, "$host.evil", false, 0))
        assertFalse(request.valid(host, "$host@other.example", false, 0))
        assertFalse(request.valid(null, host, false, 0))
        assertFalse(request.valid(host, host, false, 90000))
        val loop = "http://localhost:17884"
        assertFalse(request.copy(origin = loop).valid(loop, loop, false, 0))
        assertTrue(request.copy(origin = loop).valid(loop, loop, true, 0))
    }

    @Test fun rejectAmbiguousPrompts() {
        for (r in listOf(request.copy(device="A\nB"), request.copy(device="A\u202EB"),
            request.copy(device="x".repeat(41)), request.copy(challenge="abc"),
            request.copy(action="transfer"),request.copy(expiresAt=120001))) {
            assertFalse(r.valid(host, host, false, 0))
        }
    }

    @Test fun signingCompletesAfterPauseOrActivityReplacement() {
        val call = Any()
        val owner = Any()
        assertEquals(ConnectDelivery.DELIVER, connectDelivery(call, call, owner, owner))
        assertEquals(ConnectDelivery.REJECT, connectDelivery(call, call, owner, null))
        assertEquals(ConnectDelivery.REJECT, connectDelivery(call, call, owner, Any()))
    }

    @Test fun lateSignatureCannotCompleteOrCancelAnotherRequest() {
        val call = Any()
        val owner = Any()
        assertEquals(ConnectDelivery.IGNORE, connectDelivery(call, null, owner, owner))
        assertEquals(ConnectDelivery.IGNORE, connectDelivery(call, Any(), owner, owner))
        assertEquals(ConnectDelivery.IGNORE, connectDelivery(call, Any(), owner, null))
    }
}
