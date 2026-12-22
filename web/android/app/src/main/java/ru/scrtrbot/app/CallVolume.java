package ru.scrtrbot.app;

import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.view.KeyEvent;

import static android.media.AudioDeviceInfo.*;
import static android.media.AudioManager.*;

final class CallVolume {
    static boolean controlsMedia(int mode, int device) {
        return mode == MODE_NORMAL || (mode == MODE_IN_COMMUNICATION &&
            (device == TYPE_BUILTIN_SPEAKER || device == TYPE_BUILTIN_SPEAKER_SAFE || device == TYPE_BLUETOOTH_A2DP));
    }

    private static int communicationDevice(AudioManager audio) {
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo device = audio.getCommunicationDevice();
            return device == null ? TYPE_UNKNOWN : device.getType();
        }
        return audio.isSpeakerphoneOn() ? TYPE_BUILTIN_SPEAKER : TYPE_UNKNOWN;
    }

    static boolean handle(AudioManager audio, KeyEvent event) {
        int direction;
        switch (event.getKeyCode()) {
            case KeyEvent.KEYCODE_VOLUME_UP: direction = ADJUST_RAISE; break;
            case KeyEvent.KEYCODE_VOLUME_DOWN: direction = ADJUST_LOWER; break;
            default: return false;
        }
        int mode = audio.getMode();
        if (!controlsMedia(mode, mode == MODE_IN_COMMUNICATION ? communicationDevice(audio) : TYPE_UNKNOWN)) return false;
        // Android can ignore the window's suggested stream during microphone capture.
        if (event.getAction() == KeyEvent.ACTION_DOWN) {
            audio.adjustStreamVolume(STREAM_MUSIC, direction, FLAG_SHOW_UI);
        }
        return true;
    }
}
