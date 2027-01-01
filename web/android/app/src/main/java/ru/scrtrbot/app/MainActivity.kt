package ru.scrtrbot.app

import android.app.KeyguardManager
import android.os.PowerManager
import android.os.SystemClock
import android.os.Bundle
import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.app.DownloadManager
import android.net.Uri
import android.os.Environment
import android.widget.Toast
import android.webkit.PermissionRequest
import com.getcapacitor.BridgeWebChromeClient
import com.getcapacitor.BridgeWebViewClient
import android.webkit.WebView
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import com.getcapacitor.BridgeActivity
import com.getcapacitor.CapConfig
import org.json.JSONObject

class MainActivity : BridgeActivity() {
    companion object {
        var resumed: MainActivity? = null
        internal val power = PowerCall()
    }

    private val replyClick = ReplyClick()

    public override fun onResume() { super.onResume(); resumed = this; openReply(); signalPower() }
    public override fun onPause() {
        if (resumed === this) resumed = null
        if (!canStartPowerCall()) cancelPowerLaunch()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            openReply()
            signalPower()
        }
    }

    override fun load() {
        HostAddress.get(this)?.let { findViewById<ComposerWebView>(com.getcapacitor.android.R.id.webview).bindHost(it) }
        super.load()
    }

    public override fun onCreate(savedInstanceState: Bundle?) {
        val host = HostAddress.get(this)
        config = CapConfig.Builder(this).apply {
            setPluginsConfiguration(JSONObject().put("SystemBars", JSONObject().put("style", "DARK")))
            if (host == null) setStartPath("/setup.html") else setServerUrl(host)
        }.create()
        if (Build.VERSION.SDK_INT >= 30) registerPlugin(SecretaryConnectPlugin::class.java)
        registerPlugin(AndroidActionsPlugin::class.java)
        registerPlugin(GeoReminders::class.java)
        registerPlugin(HostPlugin::class.java)
        registerPlugin(SharePlugin::class.java)
        registerPlugin(DownloadsPlugin::class.java)
        registerPlugin(ApkUpdatePlugin::class.java)
        super.onCreate(savedInstanceState)
        startGeo(this)
        bridge.webViewClient = object : BridgeWebViewClient(bridge) {
            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                (view as ComposerWebView).endCallAudio()
                super.onPageStarted(view, url, favicon)
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                (view as ComposerWebView).imageRequest(request) ?: super.shouldInterceptRequest(view, request)
        }
        bridge.webView.webChromeClient = object : BridgeWebChromeClient(bridge) {
            override fun onPermissionRequest(request: PermissionRequest) {
                val expected = host?.let { Uri.parse(it) }
                val origin = request.origin
                fun port(uri: Uri) = if (uri.port != -1) uri.port else if (uri.scheme == "https") 443 else 80
                if (expected == null || origin.scheme != expected.scheme || origin.host != expected.host || port(origin) != port(expected) ||
                    request.resources.any { it != PermissionRequest.RESOURCE_AUDIO_CAPTURE && it != PermissionRequest.RESOURCE_VIDEO_CAPTURE }) request.deny()
                else super.onPermissionRequest(request)
            }
        }
        // Capacitor can dispatch the initial intent to onNewIntent inside super.onCreate.
        val action = intent?.action
        val powerLaunch = power.alreadyAccepted(action) || receivePower(action)
        if (host != null) {
            ContextCompat.startForegroundService(this, Intent(this, ReplyService::class.java))
            if (!powerLaunch && Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 2)
        }
        // WebView does not download files by itself: the system downloader saves them to Downloads with the login cookie.
        bridge.webView.setDownloadListener { url, userAgent, disposition, mimeType, _ ->
            val name = URLUtil.guessFileName(url, disposition, mimeType)
            val request = DownloadManager.Request(Uri.parse(url))
                .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
                .addRequestHeader("User-Agent", userAgent)
                .setMimeType(mimeType)
                .setTitle(name)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            try {
                val id = getSystemService(DownloadManager::class.java).enqueue(request)
                DownloadsPlugin.record(this, id, name)
                Toast.makeText(this, "Скачиваю $name", Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                Toast.makeText(this, "Не удалось начать загрузку: ${e.localizedMessage}", Toast.LENGTH_LONG).show()
            }
        }
        receiveReply(intent)
        share(intent)
    }

    internal fun receivePower(action: String?): Boolean {
        val host = if (canStartPowerCall()) HostAddress.get(this) else null
        if (!power.accept(action, host, SystemClock.elapsedRealtime())) return false
        replyClick.action = null
        signalPower()
        return true
    }

    internal fun powerForeground() = resumed === this && !isFinishing && !isDestroyed && hasWindowFocus()

    private fun signalPower() {
        if (!power.pending || !powerForeground()) return
        if (!canStartPowerCall()) cancelPowerLaunch()
        else bridge.triggerWindowJSEvent("secretary-power")
    }

    private fun cancelPowerLaunch() {
        power.cancel()
        bridge.triggerWindowJSEvent("secretary-power-cancel")
    }

    internal fun powerHost(): String? {
        if (!powerForeground()) return null
        val host = HostAddress.get(this)
        val page = bridge.webView.url.orEmpty().substringBefore('#').substringBefore('?')
        val trusted = host != null && (page == host.trimEnd('/') || page == host.trimEnd('/') + "/")
        return if (trusted && canStartPowerCall()) host else null
    }

    internal fun takePowerCall(id: String?): Boolean {
        if (!powerForeground()) return false
        return power.take(id, powerHost(), SystemClock.elapsedRealtime())
    }

    private fun receiveReply(intent: Intent?) {
        if (intent?.action == "ru.scrtrbot.app.GEO") {
            intent.action = null
            startActivity(Intent(this, GeoActivity::class.java))
            return
        }
        val action = intent?.action ?: return
        if (!action.startsWith("reply.")) return
        power.cancel()
        intent.action = null
        replyClick.action = action
        openReply()
    }

    internal fun openReply() {
        if (replyClick.action == null || resumed !== this || !hasWindowFocus()) return
        val target = ReplyService.target ?: return
        if (target.address != HostAddress.get(this)) return
        val unlocked = getSystemService(PowerManager::class.java).isInteractive &&
            !getSystemService(KeyguardManager::class.java).isKeyguardLocked
        val path = replyClick.consume(target, unlocked) ?: return
        bridge.webView.loadUrl(target.address + path)
    }

    private fun share(intent: Intent?) {
        (bridge.getPlugin("Share")?.instance as? SharePlugin)?.receive(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!receivePower(intent.action)) {
            receiveReply(intent)
            share(intent)
        }
    }
    public override fun onStop() {
        if (!power.awaitingActivity) cancelPowerLaunch()
        CookieManager.getInstance().flush()
        super.onStop()
    }
}
