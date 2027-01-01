package ru.scrtrbot.app

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray
import org.json.JSONObject

@CapacitorPlugin(name = "Downloads")
class DownloadsPlugin : Plugin() {
    companion object {
        fun record(context: Context, id: Long, name: String) =
            record(context, JSONObject().put("id", id.toString()).put("name", name))

        @Synchronized private fun record(context: Context, entry: JSONObject) {
            val prefs = context.getSharedPreferences("downloads", Context.MODE_PRIVATE)
            val items = JSONArray(prefs.getString("items", "[]"))
            items.put(entry)
            prefs.edit().putString("items", items.toString()).commit()
        }
    }

    private val manager get() = context.getSystemService(DownloadManager::class.java)
    private fun saved() = JSONArray(context.getSharedPreferences("downloads", Context.MODE_PRIVATE).getString("items", "[]"))

    private val pending = mutableMapOf<String, PendingDownload>()

    private fun trusted(call: PluginCall, action: () -> Unit) {
        activity.runOnUiThread {
            val view = bridge.webView as? ComposerWebView
            val host = HostAddress.get(context)
            val page = view?.url?.let(Uri::parse)
            val origin = host?.let(Uri::parse)
            if (view == null || view.legacyBridge || bridge.config.isUsingLegacyBridge ||
                origin == null || page == null || page.scheme != origin.scheme || page.authority != origin.authority ||
                !(origin.scheme == "https" || (origin.scheme == "http" && origin.host == "localhost"))) {
                call.reject("Откройте приложение на выбранном Host")
                return@runOnUiThread
            }
            bridge.execute {
                try { action() }
                catch (e: Exception) { call.reject("Не удалось выполнить загрузку", e) }
            }
        }
    }

    @PluginMethod
    fun begin(call: PluginCall) = trusted(call) {
        val item = PendingDownload(context, call.getString("name").orEmpty(), call.data.getLong("size"))
        pending[item.id] = item
        call.resolve(JSObject().put("id", item.id))
    }

    @PluginMethod
    fun write(call: PluginCall) {
        val item = pending[call.getString("id")] ?: return call.reject("Загрузка не найдена")
        try {
            val data = call.getString("data") ?: return call.reject("Нет данных")
            require(data.length <= 180000)
            item.write(Base64.decode(data, Base64.NO_WRAP))
            call.resolve()
        } catch (e: Exception) { call.reject("Не удалось записать файл", e) }
    }

    @PluginMethod
    fun finish(call: PluginCall) {
        val item = pending[call.getString("id")] ?: return call.reject("Загрузка не найдена")
        try {
            val name = item.finish()
            record(context, JSONObject().put("id", item.id).put("name", name)
                .put("uri", item.uri.toString()).put("size", item.size).put("status", "complete"))
            pending.remove(item.id)
            call.resolve()
        } catch (e: Exception) { call.reject("Не удалось сохранить файл", e) }
    }

    @PluginMethod
    fun abort(call: PluginCall) {
        try {
            val id = call.getString("id")
            pending[id]?.abort()
            pending.remove(id)
            call.resolve()
        } catch (e: Exception) { call.reject("Не удалось удалить временный файл", e) }
    }

    override fun load() {
        PendingDownload.recover(context)
    }

    override fun handleOnDestroy() {
        pending.values.forEach { runCatching { it.abort() } }
        pending.clear()
    }

    @PluginMethod
    fun list(call: PluginCall) {
        try {
            val saved = saved()
            val items = JSONArray()
            for (i in saved.length() - 1 downTo 0) {
                val entry = saved.getJSONObject(i)
                if (entry.has("uri")) {
                    val available = try { context.contentResolver.openFileDescriptor(Uri.parse(entry.getString("uri")), "r")?.use { true } ?: false }
                        catch (_: Exception) { false }
                    if (!available) entry.put("status", "unavailable")
                    items.put(entry)
                    continue
                }
                val id = entry.getString("id").toLong()
                val item = JSONObject().put("id", id.toString()).put("name", entry.getString("name"))
                manager.query(DownloadManager.Query().setFilterById(id)).use { cursor ->
                    if (cursor != null && cursor.moveToFirst()) {
                        val status = when (cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))) {
                            DownloadManager.STATUS_SUCCESSFUL -> "complete"
                            DownloadManager.STATUS_FAILED -> "failed"
                            DownloadManager.STATUS_RUNNING -> "running"
                            else -> "pending"
                        }
                        val uri = if (status == "complete") manager.getUriForDownloadedFile(id)?.takeIf {
                            try { context.contentResolver.openFileDescriptor(it, "r")?.use { true } ?: false }
                            catch (_: Exception) { false }
                        } else null
                        item.put("status", if (status == "complete" && uri == null) "unavailable" else status)
                        item.put("size", cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)))
                        item.put("progress", cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)))
                        item.put("uri", uri?.toString() ?: JSONObject.NULL)
                    } else item.put("status", "unavailable").put("size", -1).put("progress", 0).put("uri", JSONObject.NULL)
                }
                items.put(item)
            }
            call.resolve(JSObject().put("items", items))
        } catch (e: Exception) { call.reject("Не удалось получить загрузки", e) }
    }

    // Older versions and ordinary links use Android's system downloader.
    @PluginMethod
    fun cancel(call: PluginCall) = trusted(call) {
        try {
            val id = call.getString("id")?.toLongOrNull() ?: return@trusted call.reject("Неверный идентификатор")
            synchronized(Companion) {
                val entries = saved()
                val index = (0 until entries.length()).firstOrNull { entries.getJSONObject(it).getString("id") == id.toString() }
                    ?: return@trusted call.reject("Загрузка не найдена")
                manager.query(DownloadManager.Query().setFilterById(id)).use { cursor ->
                    if (cursor != null && cursor.moveToFirst()) {
                        val status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                        if (status == DownloadManager.STATUS_SUCCESSFUL || status == DownloadManager.STATUS_FAILED)
                            return@trusted call.resolve()
                        manager.remove(id)
                    }
                }
                entries.remove(index)
                context.getSharedPreferences("downloads", Context.MODE_PRIVATE).edit().putString("items", entries.toString()).apply()
            }
            call.resolve()
        } catch (e: Exception) { call.reject("Не удалось отменить скачивание", e) }
    }

    private fun send(call: PluginCall, action: String) {
        try {
            val id = call.getString("id")
            val saved = saved()
            val entry = (0 until saved.length()).map { saved.getJSONObject(it) }.find { it.getString("id") == id }
                ?: return call.reject("Загрузка не найдена")
            val uri = if (entry.has("uri")) Uri.parse(entry.getString("uri"))
                else manager.getUriForDownloadedFile(entry.getLong("id")) ?: return call.reject("Файл недоступен")
            val mime = context.contentResolver.getType(uri) ?: "application/octet-stream"
            val intent = Intent(action).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (action == Intent.ACTION_VIEW) intent.setDataAndType(uri, mime)
            else intent.setType(mime).putExtra(Intent.EXTRA_STREAM, uri)
            activity.startActivity(Intent.createChooser(intent, if (action == Intent.ACTION_VIEW) "Открыть файл" else "Поделиться файлом"))
            call.resolve()
        } catch (e: Exception) { call.reject("Не удалось открыть файл", e) }
    }

    @PluginMethod fun open(call: PluginCall) = send(call, Intent.ACTION_VIEW)
    @PluginMethod fun share(call: PluginCall) = send(call, Intent.ACTION_SEND)
}
