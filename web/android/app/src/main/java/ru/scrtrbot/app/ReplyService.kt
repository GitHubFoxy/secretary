package ru.scrtrbot.app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import java.util.UUID
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONException
import org.json.JSONObject

class ReplyService : Service() {
    companion object {
        private fun state(context: Context) = context.getSharedPreferences("replies", Context.MODE_PRIVATE)
        internal var target: ReplyTarget? = null
            private set
        private fun currentScope(context: Context) = state(context).getString("scope", null).orEmpty()
        fun clearReplies(context: Context) {
            target = null
            state(context).edit().clear().apply()
            val manager = context.getSystemService(NotificationManager::class.java)
            for (card in manager.activeNotifications) {
                if (card.id == 2) manager.cancel(card.tag, card.id)
            }
        }
    }
    private val handler = Handler(Looper.getMainLooper())
    private val client = OkHttpClient.Builder().pingInterval(30, TimeUnit.SECONDS).build()
    private var socket: WebSocket? = null
    private var stopped = false

    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel("connection", "Подключение к Host", NotificationManager.IMPORTANCE_LOW))
            manager.createNotificationChannel(NotificationChannel("replies", "Ответы Secretary", NotificationManager.IMPORTANCE_DEFAULT))
        }
        startForeground(1, NotificationCompat.Builder(this, "connection")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Secretary работает в фоне")
            .setOngoing(true).build())
        connect()
    }

    private fun connect() {
        val host = HostAddress.get(this) ?: return stopSelf()
        val cookie = CookieManager.getInstance().getCookie(host)
        if (cookie.isNullOrEmpty()) { retry(); return }
        val request = Request.Builder().url("$host/ws").header("Cookie", cookie).build()
        socket = client.newWebSocket(request, Connection(host))
    }

    private inner class Connection(val host: String) : WebSocketListener() {
        private var queue: ReplyQueue? = null
        private var scope = ""
        private var requestId: String? = null

        private fun current(ws: WebSocket) = !stopped && socket === ws &&
            HostAddress.get(this@ReplyService) == host &&
            (scope.isEmpty() || scope == currentScope(this@ReplyService))

        private fun disconnect(ws: WebSocket) {
            if (socket !== ws || stopped) return
            target = null
            socket = null
            ws.cancel()
            retry()
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            handler.post { disconnect(webSocket) }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, reason)
            handler.post { disconnect(webSocket) }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            handler.post { disconnect(webSocket) }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            handler.post {
                if (!current(webSocket)) return@post
                try {
                    receive(webSocket, JSONObject(text))
                } catch (_: JSONException) {
                    disconnect(webSocket)
                } catch (_: IllegalArgumentException) {
                    disconnect(webSocket)
                }
            }
        }

        private fun hello(ws: WebSocket, message: JSONObject) {
            require(scope.isEmpty())
            val db = message.optString("replyHost")
            val maximum = message.optLong("replyCursor", -1)
            val prefs = state(this@ReplyService)
            val saved = ReplyTarget(
                prefs.getString("address", null).orEmpty(),
                currentScope(this@ReplyService),
                prefs.getString("db", null).orEmpty(),
                prefs.getLong("cursor", -1).takeIf { it >= 0 }
            )
            val confirmed = saved.confirm(host, db, maximum)
            scope = confirmed.scope
            if (scope != saved.scope) {
                clearReplies(this@ReplyService)
                prefs.edit().putString("address", host).putString("db", db).putString("scope", scope).apply()
            }
            if (db.isNotEmpty() && maximum >= 0) startQueue(ws, confirmed.resumeFrom, maximum)
            if (!current(ws)) return
            target = confirmed
            MainActivity.resumed?.openReply()
        }

        private fun startQueue(ws: WebSocket, previous: Long?, maximum: Long) {
            val prefs = state(this@ReplyService)
            val manager = getSystemService(NotificationManager::class.java)
            val cards = manager.activeNotifications.mapNotNullTo(mutableSetOf()) {
                if (it.id == 2) replyCursor(it.tag, scope) else null
            }
            queue = ReplyQueue(
                save = { prefs.edit().putLong("cursor", it).apply() },
                request = { after ->
                    requestId = UUID.randomUUID().toString()
                    val command = JSONObject().put("type", "replies").put("after", after).put("requestId", requestId)
                    if (!ws.send(command.toString())) disconnect(ws)
                },
                later = { delay, task -> handler.postDelayed({ if (current(ws)) task() }, delay) },
                show = { notifyReply(scope, it.cursor.toString(), it.text) },
                cancel = { manager.cancel("reply.$scope.$it", 2) }
            ).also { it.start(previous, maximum, cards) }
        }

        private fun JSONObject.reply() = Reply(getLong("cursor"), getString("text").trim())

        private fun receive(ws: WebSocket, message: JSONObject) {
            when (message.optString("type")) {
                "hello" -> hello(ws, message)
                "secretary_reply" -> {
                    if (queue != null) queue?.live(message.reply())
                    else if (scope.isNotEmpty()) {
                        val text = message.optString("text").trim()
                        if (text.isNotEmpty()) notifyReply(scope, "legacy-${UUID.randomUUID()}", text)
                    }
                }
                "replySeen" -> queue?.read(message.getLong("cursor"),
                    if (message.has("sessionId")) message.optLong("sessionId", 0L) else 1L)
                "reply", "error" -> {
                    if (requestId == null || message.optString("requestId") != requestId) return
                    if (message.getString("type") == "error") return disconnect(ws)
                    requestId = null
                    val items = message.getJSONArray("items")
                    queue?.page(List(items.length()) { items.getJSONObject(it).reply() },
                        message.getLong("through"), message.getBoolean("hasMore"))
                }
            }
        }
    }

    private fun notifyReply(scope: String, id: String, answer: String) {
        val tag = "reply.$scope.$id"
        val intent = Intent(this, MainActivity::class.java).setAction(tag)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pending = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(this, "replies")
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle("Secretary")
            .setContentText(answer.take(200))
            .setStyle(NotificationCompat.BigTextStyle().bigText(answer.take(500)))
            .setContentIntent(pending).setAutoCancel(true).setOnlyAlertOnce(true).build()
        getSystemService(NotificationManager::class.java).notify(tag, 2, notification)
    }

    private fun retry() { if (!stopped) handler.postDelayed({ if (!stopped) connect() }, 10_000) }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onDestroy() {
        target = null
        stopped = true
        handler.removeCallbacksAndMessages(null)
        socket?.cancel()
        client.dispatcher.executorService.shutdown()
        super.onDestroy()
    }
}
