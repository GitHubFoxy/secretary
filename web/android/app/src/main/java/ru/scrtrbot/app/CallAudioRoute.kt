package ru.scrtrbot.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioManager.*
import android.os.Build
import android.view.KeyEvent

// getUserMedia can put Android in communication mode, but Web Audio PCM is USAGE_MEDIA.
// The communication device describes the microphone path, not necessarily the media sink.
internal fun mediaAdjustment(key: Int, mode: Int, focused: Boolean): Int? {
    if (!focused || (mode != MODE_NORMAL && mode != MODE_IN_COMMUNICATION)) return null
    return when (key) {
        KeyEvent.KEYCODE_VOLUME_UP -> ADJUST_RAISE
        KeyEvent.KEYCODE_VOLUME_DOWN -> ADJUST_LOWER
        else -> null
    }
}

internal class CallAudioRoute(
    private val context: Context,
    private val notifyPage: (String) -> Unit
) : AudioDeviceCallback(), AudioManager.OnAudioFocusChangeListener {
    private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var closed = false
    private var focused = false
    // A headset can become active without being added to the list of connected devices.
    private val communicationListener = if (Build.VERSION.SDK_INT >= 31) {
        AudioManager.OnCommunicationDeviceChangedListener { if (focused) notifyPage("route") }
    } else null
    private val request = if (Build.VERSION.SDK_INT >= 26) {
        AudioFocusRequest.Builder(AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener(this)
            .setWillPauseWhenDucked(true)
            .build()
    } else null

    @Suppress("DEPRECATION")
    fun start() {
        audio.registerAudioDeviceCallback(this, null)
        if (Build.VERSION.SDK_INT >= 31) {
            audio.addOnCommunicationDeviceChangedListener(context.mainExecutor, requireNotNull(communicationListener))
        }
        val result = if (Build.VERSION.SDK_INT >= 26) audio.requestAudioFocus(requireNotNull(request))
            else audio.requestAudioFocus(this, STREAM_MUSIC, AUDIOFOCUS_GAIN_TRANSIENT)
        onAudioFocusChange(if (result == AUDIOFOCUS_REQUEST_GRANTED) AUDIOFOCUS_GAIN else AUDIOFOCUS_LOSS)
    }

    override fun onAudioFocusChange(change: Int) {
        if (closed) return
        focused = change == AUDIOFOCUS_GAIN
        notifyPage(when {
            focused -> "ready"
            change == AUDIOFOCUS_LOSS -> "lost"
            else -> "interrupted"
        })
    }

    private fun devicesChanged(devices: Array<out AudioDeviceInfo>) {
        if (focused && devices.any { it.isSink }) notifyPage("route")
    }

    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = devicesChanged(added)
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = devicesChanged(removed)

    fun handle(event: KeyEvent): Boolean {
        val direction = mediaAdjustment(event.keyCode, audio.mode, focused) ?: return false
        if (event.action == KeyEvent.ACTION_DOWN) {
            audio.adjustStreamVolume(STREAM_MUSIC, direction, FLAG_SHOW_UI)
        }
        return true
    }

    @Suppress("DEPRECATION")
    fun close() {
        closed = true
        focused = false
        audio.unregisterAudioDeviceCallback(this)
        if (Build.VERSION.SDK_INT >= 31) {
            audio.removeOnCommunicationDeviceChangedListener(requireNotNull(communicationListener))
        }
        if (Build.VERSION.SDK_INT >= 26) audio.abandonAudioFocusRequest(requireNotNull(request))
        else audio.abandonAudioFocus(this)
    }
}
