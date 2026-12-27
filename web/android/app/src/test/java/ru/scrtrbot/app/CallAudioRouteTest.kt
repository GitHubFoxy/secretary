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

    @Test fun windowUsesMediaAcrossMicAndHeadsetChangesThenRestoresDefault() {
        var stream = USE_DEFAULT_STREAM_TYPE
        val changes = mutableListOf<Int>()
        val volume = CallVolume({ stream }) { stream = it; changes.add(it) }
        volume.update(MODE_NORMAL, false)
        for (mode in listOf(MODE_IN_COMMUNICATION, MODE_NORMAL, MODE_IN_COMMUNICATION)) {
            volume.update(mode, true)
            assertEquals(STREAM_MUSIC, stream)
        }
        volume.update(MODE_IN_COMMUNICATION, false)
        volume.update(MODE_NORMAL, false)
        assertEquals(listOf(STREAM_MUSIC, USE_DEFAULT_STREAM_TYPE), changes)
    }

    @Test fun phoneAndLostFocusRestoreTheCurrentWindowsOwnChoice() {
        var stream = STREAM_VOICE_CALL
        val volume = CallVolume({ stream }) { stream = it }
        volume.update(MODE_IN_COMMUNICATION, true)
        assertEquals(STREAM_MUSIC, stream)
        volume.update(MODE_RINGTONE, true)
        assertEquals(STREAM_VOICE_CALL, stream)
        volume.update(MODE_IN_CALL, true)
        assertEquals(STREAM_VOICE_CALL, stream)
        stream = STREAM_ALARM
        volume.update(MODE_NORMAL, true)
        assertEquals(STREAM_MUSIC, stream)
        volume.update(MODE_NORMAL, false)
        assertEquals(STREAM_ALARM, stream)
    }

    @Test fun closingDoesNotOverwriteAReplacementStream() {
        var stream = USE_DEFAULT_STREAM_TYPE
        val volume = CallVolume({ stream }) { stream = it }
        volume.update(MODE_NORMAL, true)
        stream = STREAM_RING
        volume.update(MODE_NORMAL, false)
        assertEquals(STREAM_RING, stream)
    }
}
