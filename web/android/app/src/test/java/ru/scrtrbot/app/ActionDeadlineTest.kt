package ru.scrtrbot.app

import org.junit.Assert.*
import org.junit.Test

class ActionDeadlineTest {
    @Test fun clockChangesNeverExtendAuthorization() {
        val deadline = ActionDeadline(2000, 1000, 50)
        assertTrue(deadline.live(1999, 1049))
        assertFalse(deadline.live(800, 1050))
        assertFalse(deadline.live(2000, 51))
        assertFalse(ActionDeadline(100, 200, 1).live(50, 1))
        assertEquals(4500L, ActionDeadline(9000, 100, 0).timeout)
    }

    @Test fun pollingOnlyForTransientReadsWithTimeToReply() {
        val deadline = ActionDeadline(5000, 0, 0)
        assertTrue(deadline.canSettle("inspect", "not_ready", 300))
        assertFalse(deadline.canSettle("inspect", "not_ready", 2000))
        assertFalse(ActionDeadline(300, 0, 0).canSettle("inspect", "not_ready", 0))
        for (reason in listOf("sensitive", "unsupported_layout", "window_changed", "authorization"))
            assertFalse(deadline.canSettle("inspect", reason, 1))
        for (action in listOf("open","input","click","back","scroll_up"))
            assertFalse(deadline.canSettle(action, "not_ready", 1))
    }
}
