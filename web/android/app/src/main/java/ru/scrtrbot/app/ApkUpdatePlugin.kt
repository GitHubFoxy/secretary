package ru.scrtrbot.app

import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.CookieManager
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class ApkProvider : FileProvider()

@CapacitorPlugin(name = "ApkUpdate")
class ApkUpdatePlugin : Plugin() {
    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(5, TimeUnit.MINUTES)
        .build()
    private val pending = mutableSetOf<String>()
    private class Reply(val data: JSObject, val intent: Intent? = null, val file: File? = null)

    @PluginMethod
    fun current(call: PluginCall) = runUpdate(call) {
        val installed = installed()
        Reply(JSObject().put("versionCode", installed.code).put("versionName", installed.name))
    }

    @PluginMethod
    fun check(call: PluginCall) = runUpdate(call) { host ->
        val update = available(host)
        val result = JSObject().put("available", update != null)
        if (update != null) {
            result.put("versionCode", update.code).put("versionName", update.name)
                .put("sha256", update.sha256).put("size", update.size)
        }
        Reply(result)
    }

    @PluginMethod
    fun install(call: PluginCall) = runUpdate(call) { host ->
        val expected = call.getString("sha256")
        if (expected == null || !expected.matches(SHA256_HEX))
            throw UpdateError("Неверная контрольная сумма обновления")
        val update = available(host)
        if (update == null || !update.sha256.equals(expected, ignoreCase = true))
            throw UpdateError("Обновление изменилось. Проверьте обновления ещё раз")

        @Suppress("DEPRECATION")
        if (Build.VERSION.SDK_INT < 26 && Settings.Secure.getInt(
                context.contentResolver, Settings.Secure.INSTALL_NON_MARKET_APPS, 0
            ) == 0
        ) throw UpdateError("На Android 7 установка из неизвестных источников запрещена в настройках безопасности")
        if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
            val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            return@runUpdate Reply(JSObject().put("status", "permission"), settings)
        }

        val directory = File(context.cacheDir, "updates")
        directory.mkdirs()
        directory.listFiles()?.forEach { it.delete() }
        val file = File.createTempFile("update-", ".apk", directory)
        try {
            request(host, "/api/android/update.apk").use { response ->
                val body = response.body
                if (response.code != 200 || body == null) throw UpdateError("Host не отдал APK")
                if (body.contentLength() >= 0 && body.contentLength() != update.size)
                    throw UpdateError("Размер APK не совпадает с заявленным")
                file.outputStream().use { update.download(body.byteStream(), it) }
            }
            val apk = context.packageManager.getPackageArchiveInfo(file.path, flags)
                ?: throw UpdateError("Android не распознал подписанный APK")
            update.verify(installed(), apk.identity())
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", file)
            val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            val installer = context.packageManager.queryIntentActivities(
                intent, PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY
            ).firstOrNull { it.activityInfo.exported }?.activityInfo
                ?: throw UpdateError("Системный установщик APK недоступен")
            intent.component = ComponentName(installer.packageName, installer.name)
            Reply(JSObject().put("status", "installer"), intent, file)
        } catch (e: Exception) {
            file.delete()
            throw e
        }
    }

    private fun request(host: HttpUrl, path: String): okhttp3.Response {
        val url = host.newBuilder().encodedPath(path).build()
        val request = Request.Builder().url(url).header("Accept-Encoding", "identity")
        CookieManager.getInstance().getCookie(url.toString())?.let { request.header("Cookie", it) }
        return client.newCall(request.build()).execute()
    }

    private fun available(host: HttpUrl): ApkUpdate? {
        request(host, "/api/android/update").use { response ->
            if (response.code == 204) return null
            if (response.code == 401 || response.code == 403) throw UpdateError("Войдите на Host ещё раз")
            if (response.code != 200) throw UpdateError("Не удалось проверить обновление на Host")
            val body = response.peekBody(16385).bytes()
            if (body.size > 16384) throw UpdateError("Слишком большой ответ Host")
            val json = try {
                JSONObject(body.toString(Charsets.UTF_8))
            } catch (_: org.json.JSONException) {
                throw UpdateError("Host вернул неверные данные обновления")
            }
            fun number(key: String) = when (val value = json.opt(key)) {
                is Long -> value
                is Int -> value.toLong()
                else -> 0L
            }
            val update = ApkUpdate(number("versionCode"), json.opt("versionName") as? String ?: "",
                (json.opt("sha256") as? String)?.lowercase() ?: "", number("size"))
            return update.takeIf { it.code > installed().code }
        }
    }

    @Suppress("DEPRECATION")
    private val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
        else PackageManager.GET_SIGNATURES

    private fun installed() = context.packageManager.getPackageInfo(context.packageName, flags).identity()

    @Suppress("DEPRECATION")
    private fun PackageInfo.identity(): ApkIdentity {
        val certificates = if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else signatures
        val code = if (Build.VERSION.SDK_INT >= 28) longVersionCode else versionCode.toLong()
        return ApkIdentity(packageName, code, versionName, certificates.orEmpty().map { it.toCharsString() }.toSet())
    }

    private fun origin(): HttpUrl {
        if (activity.isDestroyed || activity.isFinishing) throw UpdateError("Откройте приложение ещё раз")
        val view = bridge.webView as? ComposerWebView
        if (view == null || view.legacyBridge || bridge.config.isUsingLegacyBridge)
            throw UpdateError("Обновление недоступно в этом WebView")
        return updateHost(HostAddress.get(context), view.url)
    }

    private fun runUpdate(call: PluginCall, work: (HttpUrl) -> Reply) {
        activity.runOnUiThread {
            val method = call.methodName
            val host = try { origin() } catch (e: UpdateError) {
                return@runOnUiThread call.reject(e.message)
            }
            if (!pending.add(method)) return@runOnUiThread call.reject("Дождитесь окончания операции")
            thread(name = "ApkUpdate") {
                val result = runCatching { work(host) }
                activity.runOnUiThread {
                    pending.remove(method)
                    try {
                        if (origin() != host) throw UpdateError("Host изменился. Повторите проверку")
                        val reply = result.getOrThrow()
                        reply.intent?.let {
                            if (MainActivity.resumed !== activity)
                                throw UpdateError("Вернитесь в приложение и повторите проверку")
                            try {
                                activity.startActivity(it)
                            } catch (_: RuntimeException) {
                                throw UpdateError("Не удалось открыть системное окно установки")
                            }
                        }
                        call.resolve(reply.data)
                    } catch (e: Exception) {
                        result.getOrNull()?.file?.delete()
                        call.reject((e as? UpdateError)?.message
                            ?: "Не удалось получить обновление. Проверьте подключение и свободное место")
                    }
                }
            }
        }
    }
}
