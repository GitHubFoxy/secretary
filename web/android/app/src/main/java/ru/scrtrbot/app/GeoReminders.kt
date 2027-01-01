package ru.scrtrbot.app

import android.content.Context
import android.content.Intent
import android.os.Build
import android.webkit.CookieManager
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

private val geoHttp = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .callTimeout(10, TimeUnit.SECONDS).build()

fun clearGeo(context: Context) {
    val app = context.applicationContext
    geoQueue.execute { GeoStore(app).use { it.clearRules() } }
}

private var syncingDevice: String? = null

fun startGeo(context: Context) {
    val app = context.applicationContext
    geoQueue.execute {
        GeoStore(app).use { store ->
            store.drainRemovals()
            val address = HostAddress.get(app) ?: return@use
            val host = store.data.optString("host")
            if (host.isNotEmpty()) store.syncGeo(address, host, null)
        }
    }
}

private fun GeoStore.syncGeo(address: String, host: String, client: PluginCall?) {
    val app = ctx
    val installation = device
    val saved = data.optString("host")
    check(saved.isEmpty() || saved == host)
    if (syncingDevice == installation) {
        client?.reject("Синхронизация уже идёт")
        return
    }
    fun currentCookie() = geoCookie(CookieManager.getInstance().getCookie(address))
    // Android 15 force-stop invalidates the mutable broadcast token.
    fun repair() = app.fenceIntent(android.app.PendingIntent.FLAG_NO_CREATE) == null
    val cookie = currentCookie()
    if (cookie == null) {
        if (client == null) refresh(repair())
        client?.reject("Не удалось синхронизировать")
        return
    }
    val probe = Request.Builder().url("$address/api/geo").header("X-Secretary-Host", host)
        .header("Cookie", cookie).build()
    if (saved.isEmpty()) save()

    fun exchange(request: Request) {
        syncingDevice = installation
        requestGeo(request) { status, body, unauthorized ->
            if (syncingDevice == installation) syncingDevice = null
            try {
                GeoStore(app).use { store ->
                    check(store.device == installation && HostAddress.get(app) == address)
                    val reply = geoReply(request.method == "GET", cookie == currentCookie(),
                        status, host, body?.optString("host"), unauthorized)
                    when (reply) {
                        GeoReply.SEND -> {
                            val payload = JSONObject().put("op", "sync").put("version", 1)
                                .put("name", Build.MODEL).put("deviceId", installation).put("events", store.events)
                            exchange(probe.newBuilder().post(payload.toString()
                                .toRequestBody("application/json".toMediaType())).build())
                            return@requestGeo
                        }
                        GeoReply.APPLY -> {
                            store.data.put("host", host)
                            store.applySnapshot(checkNotNull(body), repair())
                            client?.resolve(JSObject().put("deviceId", installation))
                            return@requestGeo
                        }
                        GeoReply.REVOKED -> store.clearRules()
                        GeoReply.OFFLINE -> if (client == null) store.refresh(repair())
                    }
                    client?.reject("Не удалось синхронизировать")
                }
            } catch (_: Exception) {
                client?.reject("Не удалось проверить напоминания")
            }
        }
    }
    exchange(probe)
}

private fun requestGeo(request: Request, finish: (Int?, JSONObject?, Boolean) -> Unit) {
    geoHttp.newCall(request).enqueue(object : Callback {
        override fun onFailure(call: Call, e: java.io.IOException) {
            geoQueue.execute { finish(null, null, false) }
        }

        override fun onResponse(call: Call, response: Response) {
            val text = response.use { runCatching { it.body?.string() }.getOrNull() }
            val body = if (response.code == 200 && text != null) runCatching { JSONObject(text) }.getOrNull() else null
            // The Host rejects a revoked cookie before it handles /api/geo.
            geoQueue.execute { finish(response.code, body, text == "Unauthorized" && response.header("X-Secretary-Host-Matched") == "1") }
        }
    })
}

@CapacitorPlugin(name = "GeoReminders")
class GeoReminders : Plugin() {

    private fun checked(call: PluginCall, action: (String, String, Context) -> Unit) {
        activity.runOnUiThread {
            val view = bridge.webView as ComposerWebView
            val address = HostAddress.get(activity)
            val host = call.getString("host")
            if (address == null || host.isNullOrBlank() || view.legacyBridge || !view.trusted()) {
                call.reject("Недоступно")
                return@runOnUiThread
            }
            val app = activity.applicationContext
            geoQueue.execute {
                try {
                    check(address == HostAddress.get(app))
                    action(address, host, app)
                } catch (_: Exception) {
                    call.reject("Не удалось проверить напоминание")
                }
            }
        }
    }

    @PluginMethod
    fun sync(call: PluginCall) = checked(call) { address, host, app ->
        GeoStore(app).use { it.syncGeo(address, host, call) }
    }

    @PluginMethod
    fun open(call: PluginCall) = checked(call) { _, host, app ->
        val id = call.getString("id")!!
        val rev = call.getInt("rev")!!
        val action = call.getString("action")!!
        GeoStore(app).use {
            check(it.data.getString("host") == host && it.rules.getJSONObject(id).getInt("rev") == rev)
            check(action in listOf("current", "map", "settings", "outside", "cancel"))
        }
        activity.runOnUiThread {
            activity.startActivity(Intent(activity, GeoActivity::class.java)
                .putExtra("id", id).putExtra("rev", rev).putExtra("action", action))
            call.resolve()
        }
    }
}
