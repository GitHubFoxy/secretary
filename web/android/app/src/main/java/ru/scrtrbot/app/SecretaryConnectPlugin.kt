package ru.scrtrbot.app

import android.app.KeyguardManager
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.WebView
import androidx.annotation.RequiresApi
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.WebViewListener
import com.getcapacitor.annotation.CapacitorPlugin
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.Executors

@RequiresApi(30)
@CapacitorPlugin(name = "SecretaryConnect")
class SecretaryConnectPlugin : Plugin() {
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var pending: PluginCall? = null
    private var signal: CancellationSignal? = null
    private val navigation = object : WebViewListener() {
        override fun onPageStarted(webView: WebView) { cancel("cancelled") }
    }

    override fun load() { bridge.addWebViewListener(navigation) }

    override fun handleOnDestroy() {
        cancel("cancelled")
        bridge.removeWebViewListener(navigation)
        worker.shutdownNow()
        super.handleOnDestroy()
    }

    private fun cancel(reason: String) {
        val call = pending ?: return
        pending = null
        main.removeCallbacksAndMessages(null)
        signal?.cancel()
        signal = null
        call.reject(reason)
    }

    private fun encode(data: ByteArray) =
        Base64.encodeToString(data, Base64.NO_WRAP or Base64.NO_PADDING or Base64.URL_SAFE)

    private fun signingOperation(request: ConnectRequest): Pair<Signature, String> {
        val alias = "secretary.connect.v1." + encode(MessageDigest.getInstance("SHA-256").digest(request.origin.toByteArray()))
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(alias)) {
            require(request.action == "bind")
            val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setUserAuthenticationRequired(true)
                .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
                .build()
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                initialize(spec)
                generateKeyPair()
            }
        }
        val signer = Signature.getInstance("SHA256withECDSA")
        signer.initSign(store.getKey(alias, null) as PrivateKey)
        return signer to encode(store.getCertificate(alias).publicKey.encoded)
    }

    @PluginMethod
    fun approve(call: PluginCall) = activity.runOnUiThread {
        if (pending != null) return@runOnUiThread call.reject("busy")
        val owner = activity
        val request = ConnectRequest(call.getString("challenge").orEmpty(), call.getString("origin").orEmpty(),
            call.getString("device").orEmpty(), call.getString("action").orEmpty(), call.getLong("expiresAt") ?: 0L)
        fun valid(): Boolean {
            val view = bridge.webView as? ComposerWebView ?: return false
            return !activity.isDestroyed && !activity.isFinishing && !view.legacyBridge && !bridge.config.isUsingLegacyBridge &&
                request.valid(HostAddress.get(activity), view.url, BuildConfig.CONTROL_LAB, System.currentTimeMillis())
        }
        if (!valid() || MainActivity.resumed !== activity || !activity.hasWindowFocus() ||
            !activity.getSystemService(KeyguardManager::class.java).isDeviceSecure)
            return@runOnUiThread call.reject("unavailable")
        pending = call
        main.postDelayed({ if (pending === call) cancel("expired") }, request.expiresAt - System.currentTimeMillis())
        worker.execute {
            val operation = runCatching { signingOperation(request) }.getOrNull()
            main.post {
                if (pending !== call) return@post
                if (operation == null || !valid() || MainActivity.resumed !== activity) return@post cancel("unavailable")
                val (signer, publicKey) = operation
                val callback = object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationError(code: Int, message: CharSequence) {
                        if (pending === call) cancel(when (code) {
                            BiometricPrompt.BIOMETRIC_ERROR_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED -> "cancelled"
                            else -> "unavailable"
                        })
                    }
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        if (pending !== call) return
                        if (!valid() || result.cryptoObject?.signature !== signer) return cancel("unavailable")
                        worker.execute {
                            val signature = runCatching { signer.update(request.bytes()); encode(signer.sign()) }.getOrNull()
                            main.post complete@{
                                when (connectDelivery(call, pending, owner, MainActivity.resumed)) {
                                    ConnectDelivery.IGNORE -> return@complete
                                    ConnectDelivery.REJECT -> return@complete cancel("unavailable")
                                    ConnectDelivery.DELIVER -> Unit
                                }
                                if (signature == null || !valid()) return@complete cancel("unavailable")
                                pending = null
                                signal = null
                                main.removeCallbacksAndMessages(null)
                                call.resolve(JSObject().put("publicKey", publicKey).put("signature", signature))
                            }
                        }
                    }
                }
                val cancellation = CancellationSignal()
                signal = cancellation
                try {
                    BiometricPrompt.Builder(activity)
                        .setTitle(if (request.action == "bind") "Привязать этот телефон?" else "Разрешить вход?")
                        .setSubtitle(request.origin)
                        .setDescription("Устройство: ${request.device}\nПодтвердите только свой запрос.")
                        .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
                        .build().authenticate(BiometricPrompt.CryptoObject(signer), cancellation, activity.mainExecutor, callback)
                } catch (_: RuntimeException) { cancel("unavailable") }
            }
        }
    }
}
