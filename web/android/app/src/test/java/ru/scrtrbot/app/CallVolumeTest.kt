package ru.scrtrbot.app

import android.media.AudioDeviceInfo.*
import android.media.AudioManager.*
import org.junit.Assert.*
import org.junit.Test

class CallVolumeTest {
    @Test fun speakerAndMediaBluetoothFollowWebAudioButHeadsetCallsStayWithAndroid() {
        for (device in listOf(TYPE_BUILTIN_SPEAKER, TYPE_BLUETOOTH_A2DP, TYPE_BLUETOOTH_SCO,
                TYPE_BLE_HEADSET, TYPE_BUILTIN_SPEAKER)) {
            val media = CallVolume.controlsMedia(MODE_IN_COMMUNICATION, device)
            assertEquals(device == TYPE_BUILTIN_SPEAKER || device == TYPE_BLUETOOTH_A2DP, media)
        }
    }

    @Test fun phoneCallTakesPriorityAndMediaReturnsAfterwards() {
        assertTrue(CallVolume.controlsMedia(MODE_NORMAL, TYPE_UNKNOWN))
        assertFalse(CallVolume.controlsMedia(MODE_RINGTONE, TYPE_BUILTIN_SPEAKER))
        assertFalse(CallVolume.controlsMedia(MODE_IN_CALL, TYPE_BUILTIN_SPEAKER))
        assertTrue(CallVolume.controlsMedia(MODE_IN_COMMUNICATION, TYPE_BUILTIN_SPEAKER))
    }
}
