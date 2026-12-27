package ru.scrtrbot.app

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.widget.Toast

internal fun Context.canStartPowerCall(): Boolean {
    val lock = getSystemService(KeyguardManager::class.java)
    return getSystemService(PowerManager::class.java).isInteractive && !lock.isKeyguardLocked && !lock.isDeviceLocked
}

class AssistantService : VoiceInteractionService()

class AssistantSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?) = AssistantSession(this)
}

class AssistantSession(private val service: AssistantSessionService) : VoiceInteractionSession(service) {
    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        try {
            MainActivity.power.cancel()
            if (!service.canStartPowerCall()) {
                Toast.makeText(service, "Разблокируйте устройство и вызовите помощника снова", Toast.LENGTH_SHORT).show()
                return
            }
            val host = HostAddress.get(service)
            val action = host?.let { MainActivity.power.issue(it, SystemClock.elapsedRealtime()) }
            val foreground = MainActivity.resumed
            if (foreground != null) {
                if (action != null) foreground.receivePower(action)
                return
            }
            // Use the ordinary singleTask launcher, not a second assistant-task WebView.
            service.startActivity(Intent(service, MainActivity::class.java).apply {
                this.action = action
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            })
            // Android can silently suppress a background launch. Never retry by itself.
            if (action != null) Handler(Looper.getMainLooper()).postDelayed({
                if (MainActivity.power.undelivered(action)) unavailable()
            }, 5000)
        } catch (_: RuntimeException) {
            unavailable()
        } finally {
            hide()
        }
    }

    private fun unavailable() {
        MainActivity.power.cancel()
        Toast.makeText(service, "Откройте Secretary и нажмите «Позвонить»", Toast.LENGTH_LONG).show()
    }
}

class AssistantRecognitionService : android.speech.RecognitionService() {
    override fun onStartListening(intent: Intent, listener: Callback) { listener.error(android.speech.SpeechRecognizer.ERROR_CLIENT) }
    override fun onStopListening(listener: Callback) {}
    override fun onCancel(listener: Callback) {}
}
