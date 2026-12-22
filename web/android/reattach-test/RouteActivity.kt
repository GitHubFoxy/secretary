package ru.scrtrbot.app

import android.app.Activity
import android.graphics.Bitmap
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import android.webkit.*
import android.widget.FrameLayout
import java.util.concurrent.CompletableFuture
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

// Copied into the archived app's debug source set only. No account or audio provider.
class RouteActivity : Activity() {
    private val origin = "https://localhost"
    private lateinit var root: FrameLayout
    private lateinit var view: ComposerWebView
    private val audio by lazy { getSystemService(AudioManager::class.java) }
    private var failures = 0

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        root = FrameLayout(this)
        setContentView(root)
        view = ComposerWebView(this, null)
        view.settings.javaScriptEnabled = true
        view.bindHost(origin)
        view.webViewClient = object : WebViewClient() {
            override fun onPageStarted(v: WebView, url: String, icon: Bitmap?) {
                // Same navigation boundary as MainActivity.onPageStarted.
                (v as ComposerWebView).endCallAudio()
                Log.i("RouteTest", "navigation $url")
            }

            override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse {
                val html = """
                    <!doctype html><title>Call</title><script>
                    window.shows = 0; window.states = []; window.starts = 0;
                    addEventListener('pageshow', () => shows++);
                    SecretaryCallAudio.onmessage = e => states.push(e.data);
                    function start() { starts++; SecretaryCallAudio.postMessage('start') }
                    </script>
                """
                return WebResourceResponse("text/html", "UTF-8", html.byteInputStream())
            }
        }
        root.addView(view)
        view.loadUrl("$origin/one")
        Thread {
            try {
                exercise()
                Log.i("RouteTest", "DONE failures=$failures")
            } catch (e: Throwable) {
                Log.e("RouteTest", "ABORT", e)
            }
        }.start()
    }

    private fun <T> ui(block: () -> T): T {
        val task = FutureTask(block)
        runOnUiThread(task)
        return task.get(10, TimeUnit.SECONDS)
    }

    private fun js(code: String): String {
        val result = CompletableFuture<String>()
        ui { view.evaluateJavascript(code) { result.complete(it) } }
        return result.get(10, TimeUnit.SECONDS)
    }

    private fun await(label: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 10000
        while (!condition()) {
            check(SystemClock.elapsedRealtime() < deadline) { "timeout: $label" }
            SystemClock.sleep(40)
        }
    }

    private fun consumed(key: Int = KeyEvent.KEYCODE_VOLUME_UP) = ui {
        view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, key))
    }

    private fun verify(label: String, ok: Boolean, detail: String) {
        if (!ok) failures++
        Log.i("RouteTest", "${if (ok) "PASS" else "FAIL"} $label $detail")
    }

    private fun keys(label: String, expected: Boolean) {
        val up = consumed()
        val down = consumed(KeyEvent.KEYCODE_VOLUME_DOWN)
        verify(label, up == expected && down == expected, "volumeUp=$up volumeDown=$down expected=$expected")
    }

    private fun start() {
        js("states.length=0; start()")
        await("ready") { js("states.includes('ready')") == "true" && consumed() }
    }

    private fun detach() = ui {
        root.removeView(view)
        check(!view.isAttachedToWindow)
    }

    private fun attach() = ui {
        root.addView(view)
        check(view.isAttachedToWindow)
    }

    private fun focus(gain: Int, state: String) {
        val other = AudioFocusRequest.Builder(gain).setOnAudioFocusChangeListener { }.build()
        js("states.length=0")
        check(ui { audio.requestAudioFocus(other) } == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        try {
            await(state) { js("states.includes('$state')") == "true" }
            keys(state, false)
        } finally {
            ui { audio.abandonAudioFocusRequest(other) }
        }
    }

    private fun exercise() {
        await("first document") { js("window.shows === 1") == "true" }
        keys("idle", false)
        start()
        keys("started", true)
        focus(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT, "interrupted")
        await("focus return") { js("states.includes('ready')") == "true" }
        keys("focus return", true)

        js("states.length=0; window.marker='same'")
        detach()
        keys("detached", false)
        attach()
        // The baseline never replies. Keep running the negative controls in that case.
        val deadline = SystemClock.elapsedRealtime() + 5000
        while (!consumed() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(40)
        keys("reattached", true)
        val document = js("[marker,shows,starts]")
        verify("same document, no additional pageshow/start", document == """["same",1,1]""", document)
        val events = js("states.filter(s=>s!=='route')")
        verify("route events", events == """["interrupted","ready"]""", events)

        start()
        js("SecretaryCallAudio.postMessage('stop')")
        await("stop") { !consumed() }
        keys("stop", false)
        detach()
        attach()
        keys("stop then attach", false)

        start()
        ui { view.loadUrl("$origin/two") }
        await("next document") { js("location.pathname==='/two' && window.shows===1") == "true" }
        keys("navigation", false)
        detach()
        attach()
        keys("navigation then attach", false)

        start()
        focus(AudioManager.AUDIOFOCUS_GAIN, "lost")
        detach()
        attach()
        keys("permanent loss then attach", false)
        start()
        keys("explicit restart", true)
        detach()
        ui { view.destroy() }
        Log.i("RouteTest", "destroyed after removal")
    }
}
