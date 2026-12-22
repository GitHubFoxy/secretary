package ru.scrtrbot.app

import android.media.AudioManager.*
import android.view.KeyEvent.*
import org.junit.Assert.*
import org.junit.Test

class CallAudioRouteTest {
    @Test fun webAudioKeysSurviveMicrophoneModeChanges() {
        for (mode in listOf(MODE_NORMAL, MODE_IN_COMMUNICATION, MODE_NORMAL)) {
            assertEquals(ADJUST_RAISE, mediaAdjustment(KEYCODE_VOLUME_UP, mode, true))
            assertEquals(ADJUST_LOWER, mediaAdjustment(KEYCODE_VOLUME_DOWN, mode, true))
            assertNull(mediaAdjustment(KEYCODE_VOLUME_MUTE, mode, true))
            assertNull(mediaAdjustment(KEYCODE_BACK, mode, true))
        }
    }

    @Test fun phoneAndFocusLossGiveKeysBackToAndroid() {
        assertNull(mediaAdjustment(KEYCODE_VOLUME_UP, MODE_RINGTONE, true))
        assertNull(mediaAdjustment(KEYCODE_VOLUME_UP, MODE_IN_CALL, true))
        assertNull(mediaAdjustment(KEYCODE_VOLUME_UP, MODE_IN_COMMUNICATION, false))
        assertEquals(ADJUST_RAISE, mediaAdjustment(KEYCODE_VOLUME_UP, MODE_IN_COMMUNICATION, true))
    }
}
