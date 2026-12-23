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
import java.util.concurrent.atomic.AtomicBoolean

private val geoHttp = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .callTimeout(10, TimeUnit.SECONDS).build()

fun clearGeo(context: Context) {
    val app = context.applicationContext
    geoQueue.execute { GeoStore(app).use { it.clearRules() } }
}

@CapacitorPlugin(name = "GeoReminders")
class GeoReminders : Plugin() {
    private val syncing = AtomicBoolean()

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
        val cookie = CookieManager.getInstance().getCookie(address)?.split(';')?.map { it.trim() }
            ?.firstOrNull { it.matches(Regex("secretary=[a-f0-9]{64}")) }
        if (cookie == null) {
            GeoStore(app).use { it.clearRules() }
            error("logout")
        }
        val payload = GeoStore(app).use { store ->
            val saved = store.data.optString("host")
            check(saved.isEmpty() || saved == host)
            store.save()
            JSONObject().put("op", "sync").put("version", 1).put("name", Build.MODEL)
                .put("deviceId", store.device).put("events", store.events)
        }
        val request = Request.Builder().url("$address/api/geo").header("Cookie", cookie)
            .header("X-Secretary-Host", host)
            .post(payload.toString().toRequestBody("application/json".toMediaType())).build()
        check(syncing.compareAndSet(false, true))
        geoHttp.newCall(request).enqueue(object : Callback {
            override fun onFailure(c: Call, e: java.io.IOException) {
                syncing.set(false)
                call.reject("Нет связи с Host")
            }
            override fun onResponse(c: Call, response: Response) {
                val body = response.use { runCatching { JSONObject(it.body!!.string()) }.getOrNull() }
                geoQueue.execute {
                    try {
                        GeoStore(app).use { store ->
                            check(store.device == payload.getString("deviceId") && HostAddress.get(app) == address)
                            if (response.code == 401) store.clearRules()
                            check(response.isSuccessful && body?.getString("host") == host)
                            store.data.put("host", host)
                            store.applySnapshot(body!!)
                            call.resolve(JSObject().put("deviceId", store.device))
                        }
                    } catch (_: Exception) {
                        call.reject("Не удалось синхронизировать")
                    } finally {
                        syncing.set(false)
                    }
                }
            }
        })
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
