package ru.scrtrbot.app

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.view.WindowManager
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
    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) setUiEnabled(false)
    }

    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                // Android 7 has no headless session API.
                window?.window?.apply {
                    addFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE)
                    clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
                    attributes = attributes.apply { alpha = 0f }
                }
            }
            if (!service.canStartPowerCall()) {
                MainActivity.power.cancel()
                Toast.makeText(service, "Разблокируйте устройство и вызовите помощника снова", Toast.LENGTH_SHORT).show()
                return
            }
            val action = MainActivity.power.begin(HostAddress.get(service), SystemClock.elapsedRealtime()) ?: return
            val foreground = MainActivity.resumed
            if (foreground != null && foreground.powerForeground()) {
                foreground.receivePower(action)
                return
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startAssistantActivity(Intent(service, PowerLaunchActivity::class.java).setAction(action))
            } else {
                service.openMain(action)
            }
            // A suppressed launch may not throw. Never retry a possibly delivered intent.
            Handler(Looper.getMainLooper()).postDelayed({
                if (MainActivity.power.expireUndelivered(action)) service.unavailable()
            }, 5000)
        } catch (_: RuntimeException) {
            MainActivity.power.cancel()
            service.unavailable()
        } finally {
            hide()
        }
    }
}

private fun Context.unavailable() {
    Toast.makeText(this, "Откройте Secretary и нажмите «Позвонить»", Toast.LENGTH_LONG).show()
}

private fun Context.openMain(action: String) {
    startActivity(Intent(this, MainActivity::class.java).setAction(action)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
}

// startAssistantActivity targets an assistant task. Only the ordinary app task
// may own a Capacitor bridge, including when the launcher already opened it.
class PowerLaunchActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            val action = intent?.action ?: return
            if (!MainActivity.power.forward(action, HostAddress.get(this), SystemClock.elapsedRealtime(), canStartPowerCall())) return
            openMain(action)
        } catch (_: RuntimeException) {
            intent?.action?.let { if (MainActivity.power.expireUndelivered(it)) unavailable() }
        } finally {
            finish()
        }
    }
}

class AssistantRecognitionService : android.speech.RecognitionService() {
    override fun onStartListening(intent: Intent, listener: Callback) { listener.error(android.speech.SpeechRecognizer.ERROR_CLIENT) }
    override fun onStopListening(listener: Callback) {}
    override fun onCancel(listener: Callback) {}
}
