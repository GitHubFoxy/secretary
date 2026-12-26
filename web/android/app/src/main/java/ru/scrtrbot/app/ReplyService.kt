package ru.scrtrbot.app

import android.Manifest
import android.content.pm.PackageManager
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
import org.json.JSONArray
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
    private val client = OkHttpClient.Builder().followRedirects(false).pingInterval(30, TimeUnit.SECONDS).build()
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
        val connection = Connection(host)
        val ws = client.newWebSocket(request, connection)
        socket = ws
        connection.awaitHello(ws)
    }

    private inner class Connection(val host: String) : WebSocketListener() {
        private var queue: ReplyQueue? = null
        private var scope = ""
        private var requestId: String? = null

        private val stateRequests = mutableMapOf<String, Set<Long>>()
        private var replyHost = ""
        @Volatile private var ended = false

        fun awaitHello(ws: WebSocket) {
            handler.postDelayed({ if (current(ws) && scope.isEmpty()) disconnect(ws) }, 30_000)
        }

        private fun current(ws: WebSocket) = !ended && !stopped && socket === ws &&
            HostAddress.get(this@ReplyService) == host &&
            (scope.isEmpty() || scope == currentScope(this@ReplyService))

        private fun disconnect(ws: WebSocket, revoked: Boolean = false) {
            if (socket !== ws || stopped) return
            if (revoked && HostAddress.get(this@ReplyService) == host &&
                currentScope(this@ReplyService).isNotEmpty()) clearReplies(this@ReplyService)
            target = null
            socket = null
            ws.cancel()
            retry()
        }

        private fun end(ws: WebSocket, revoked: Boolean) {
            // Invalidate queued delivery callbacks before the main thread handles disconnect.
            ended = true
            handler.post { disconnect(ws, revoked) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
            end(webSocket, response?.code == 401)

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            end(webSocket, code == 4401 || code == 4403)
            webSocket.close(1000, null)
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
            replyHost = db
            if (db.isNotEmpty() && maximum >= 0)
                startQueue(ws, confirmed.resumeFrom, maximum, message.optBoolean("replyStates"))
            if (!current(ws)) return
            target = confirmed
            MainActivity.resumed?.openReply()
        }

        private fun request(ws: WebSocket, command: JSONObject, cards: Set<Long>? = null) {
            val id = UUID.randomUUID().toString()
            if (cards == null) requestId = id else stateRequests[id] = cards
            if (!ws.send(command.put("requestId", id).toString())) return disconnect(ws)
            handler.postDelayed({
                if (current(ws) && (requestId == id || id in stateRequests)) disconnect(ws)
            }, 30_000)
        }

        private fun startQueue(ws: WebSocket, previous: Long?, maximum: Long, supportsStates: Boolean) {
            val prefs = state(this@ReplyService)
            val manager = getSystemService(NotificationManager::class.java)
            fun cards() = manager.activeNotifications.mapNotNullTo(mutableSetOf()) {
                if (it.id == 2) replyCursor(it.tag, scope) else null
            }
            val existing = try { cards() } catch (_: RuntimeException) { return disconnect(ws) }
            fun diagnostic(cursor: Long, reason: String) {
                if (current(ws) && cursor > 0)
                    ws.send(JSONObject(diagnosticMessage(replyHost, cursor, reason)).toString())
            }
            fun later(delay: Long, task: () -> Unit) {
                handler.postDelayed({ if (current(ws)) task() }, delay)
            }
            val delivery = ReplyDelivery(
                enabled = ::notificationsEnabled,
                active = { it in cards() },
                post = { notifyReply(scope, it.cursor.toString(), it.text) },
                remove = { manager.cancel("reply.$scope.$it", 2) },
                later = { later(250, it) },
                diagnostic = ::diagnostic
            )
            var retryScheduled = false
            fun retryDelivery() {
                if (retryScheduled) return
                retryScheduled = true
                later(10_000) {
                    retryScheduled = false
                    if (queue?.blocked != true) return@later
                    if (runCatching { notificationsEnabled() }.getOrDefault(false)) queue?.resume()
                    else retryDelivery()
                }
            }
            queue = ReplyQueue(
                save = { prefs.edit().putLong("cursor", it).apply() },
                request = { after -> request(ws, JSONObject().put("type", "replies").put("after", after)) },
                later = ::later,
                show = { reply -> delivery.show(reply).also { if (!it) retryDelivery() } },
                // Reconnect scans active cards again if Android refused a withdrawal.
                cancel = { if (!delivery.cancel(it)) disconnect(ws) },
                diagnostic = ::diagnostic,
                states = if (!supportsStates) null else { cursors ->
                    for (batch in cursors.chunked(50)) {
                        request(ws, JSONObject().put("type", "replyStates")
                            .put("replyHost", replyHost).put("cursors", JSONArray(batch)), batch.toSet())
                    }
                }
            ).also { it.start(previous, maximum, existing) }
        }

        private fun JSONObject.reply() = Reply(getLong("cursor"), getString("text").trim())

        private fun receive(ws: WebSocket, message: JSONObject) {
            val type = message.optString("type")
            if (type != "hello" && message.has("replyHost") && message.optString("replyHost") != replyHost) return
            when (type) {
                "hello" -> hello(ws, message)
                "secretary_reply" -> {
                    if (message.has("sessionId") && message.optLong("sessionId") != 1L) return
                    if (queue != null) queue?.live(message.reply())
                    else if (scope.isNotEmpty()) {
                        val text = message.optString("text").trim()
                        if (text.isNotEmpty()) runCatching {
                            if (notificationsEnabled()) notifyReply(scope, "legacy-${UUID.randomUUID()}", text)
                        }
                    }
                }
                "replySeen" -> queue?.read(message.getLong("cursor"),
                    if (message.has("sessionId")) message.optLong("sessionId", 0L) else 1L)
                "reply", "error" -> {
                    val id = message.optString("requestId")
                    val requested = stateRequests.remove(id)
                    if (requested != null) {
                        if (type == "error") return disconnect(ws)
                        val seen = message.getJSONArray("seen")
                        val confirmed = List(seen.length()) { seen.getLong(it) }.toSet()
                        require(requested.containsAll(confirmed))
                        for (cursor in confirmed) queue?.read(cursor)
                        return
                    }
                    if (id != requestId) return
                    if (message.getString("type") == "error") return disconnect(ws)
                    requestId = null
                    val items = message.getJSONArray("items")
                    queue?.page(List(items.length()) { items.getJSONObject(it).reply() },
                        message.getLong("through"), message.getBoolean("hasMore"))
                }
            }
        }
    }

    private fun notificationsEnabled(): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        val manager = getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return false
        if (Build.VERSION.SDK_INT < 26) return true
        val channel = manager.getNotificationChannel("replies") ?: return false
        return channel.importance != NotificationManager.IMPORTANCE_NONE
    }

    private fun notifyReply(scope: String, id: String, answer: String) {
        val tag = "reply.$scope.$id"
        val intent = Intent(this, MainActivity::class.java).setAction(tag)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pending = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(this, "replies")
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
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
