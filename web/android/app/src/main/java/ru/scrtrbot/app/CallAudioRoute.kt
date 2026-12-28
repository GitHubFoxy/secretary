package ru.scrtrbot.app

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioManager.*
import android.os.Build
import android.view.KeyEvent

// WebView owns capture, echo cancellation and headset routing. Do not set audio.mode
// or select a communication device just to change the volume control.
private fun mediaVolume(mode: Int, focused: Boolean) =
    focused && (mode == MODE_NORMAL || mode == MODE_IN_COMMUNICATION)

private tailrec fun Context.activity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext?.activity()
    else -> null
}

// Android can dispatch volume controls to the window without calling WebView.dispatchKeyEvent.
internal class CallVolume(private val read: () -> Int, private val write: (Int) -> Unit) {
    private var previous: Int? = null

    fun update(mode: Int, focused: Boolean) {
        if (mediaVolume(mode, focused)) {
            if (previous != null) return
            previous = read()
            write(STREAM_MUSIC)
        } else {
            val restore = previous ?: return
            previous = null
            if (read() == STREAM_MUSIC) write(restore)
        }
    }
}

internal fun mediaAdjustment(key: Int, mode: Int, focused: Boolean): Int? {
    if (!mediaVolume(mode, focused)) return null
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
    // A service overlay has no Activity. It still handles its own volume keys.
    private val volume = context.activity()?.window?.let { window ->
        CallVolume({ window.volumeControlStream }, { window.volumeControlStream = it })
    }
    private val modeListener = if (Build.VERSION.SDK_INT >= 31) {
        AudioManager.OnModeChangedListener { if (!closed) volume?.update(audio.mode, focused) }
    } else null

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
            audio.addOnModeChangedListener(context.mainExecutor, requireNotNull(modeListener))
            audio.addOnCommunicationDeviceChangedListener(context.mainExecutor, requireNotNull(communicationListener))
        }
        val result = if (Build.VERSION.SDK_INT >= 26) audio.requestAudioFocus(requireNotNull(request))
            else audio.requestAudioFocus(this, STREAM_MUSIC, AUDIOFOCUS_GAIN_TRANSIENT)
        onAudioFocusChange(if (result == AUDIOFOCUS_REQUEST_GRANTED) AUDIOFOCUS_GAIN else AUDIOFOCUS_LOSS)
    }

    override fun onAudioFocusChange(change: Int) {
        if (closed) return
        focused = change == AUDIOFOCUS_GAIN
        volume?.update(audio.mode, focused)
        notifyPage(when {
            focused -> "ready"
            change == AUDIOFOCUS_LOSS -> "lost"
            else -> "interrupted"
        })
        if (change == AUDIOFOCUS_LOSS) close()
    }

    private fun devicesChanged(devices: Array<out AudioDeviceInfo>) {
        if (focused && devices.any { it.isSink }) notifyPage("route")
    }

    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = devicesChanged(added)
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = devicesChanged(removed)

    fun handle(event: KeyEvent): Boolean {
        val mode = audio.mode
        volume?.update(mode, focused)
        val direction = mediaAdjustment(event.keyCode, mode, focused) ?: return false
        if (event.action == KeyEvent.ACTION_DOWN) {
            audio.adjustStreamVolume(STREAM_MUSIC, direction, FLAG_SHOW_UI)
        }
        return true
    }

    @Suppress("DEPRECATION")
    fun close() {
        if (closed) return
        closed = true
        focused = false
        volume?.update(audio.mode, false)
        audio.unregisterAudioDeviceCallback(this)
        if (Build.VERSION.SDK_INT >= 31) {
            audio.removeOnModeChangedListener(requireNotNull(modeListener))
            audio.removeOnCommunicationDeviceChangedListener(requireNotNull(communicationListener))
        }
        if (Build.VERSION.SDK_INT >= 26) audio.abandonAudioFocusRequest(requireNotNull(request))
        else audio.abandonAudioFocus(this)
    }
}
