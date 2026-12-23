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
    val cookie = CookieManager.getInstance().getCookie(address)?.split(';')?.map { it.trim() }
        ?.firstOrNull { it.matches(Regex("secretary=[a-f0-9]{64}")) }
    val payload = JSONObject().put("op", "sync").put("version", 1).put("name", Build.MODEL)
        .put("deviceId", installation).put("events", events)
    val builder = Request.Builder().url("$address/api/geo").header("X-Secretary-Host", host)
    if (cookie != null) builder.header("Cookie", cookie)
    val request = builder.post(payload.toString().toRequestBody("application/json".toMediaType())).build()
    if (saved.isEmpty()) save()
    syncingDevice = installation

    fun finish(status: Int?, body: JSONObject?) {
        geoQueue.execute {
            if (syncingDevice == installation) syncingDevice = null
            try {
                GeoStore(app).use { store ->
                    check(store.device == installation && HostAddress.get(app) == address)
                    // Android 15 force-stop invalidates the mutable broadcast token.
                    val decision = startup(status, app.fenceIntent(android.app.PendingIntent.FLAG_NO_CREATE) != null)
                    if (decision == Startup.REVOKE) {
                        store.clearRules()
                    } else if (status == 200 && body?.optString("host") == host) {
                        store.data.put("host", host)
                        store.applySnapshot(body, decision == Startup.REPAIR)
                        client?.resolve(JSObject().put("deviceId", installation))
                        return@execute
                    } else if (client == null) {
                        store.refresh(decision == Startup.REPAIR)
                    }
                    client?.reject("Не удалось синхронизировать")
                }
            } catch (_: Exception) {
                client?.reject("Не удалось проверить напоминания")
            }
        }
    }
    geoHttp.newCall(request).enqueue(object : Callback {
        override fun onFailure(call: Call, e: java.io.IOException) = finish(null, null)
        override fun onResponse(call: Call, response: Response) {
            val body = response.use { runCatching { JSONObject(it.body!!.string()) }.getOrNull() }
            finish(response.code, body)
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
