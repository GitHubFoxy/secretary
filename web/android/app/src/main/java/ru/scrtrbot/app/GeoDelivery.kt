package ru.scrtrbot.app

import android.app.*
import android.content.Intent
import androidx.core.app.NotificationCompat
import org.json.JSONObject

fun GeoStore.deliver(rule: JSONObject, manual: Boolean = false) {
    val manager = ctx.getSystemService(NotificationManager::class.java)
    val id = rule.getString("id")
    fun finish(kind: String) {
        rule.put("phase", kind).remove("posting")
        emit(rule, kind)
        save()
    }
    if (rule.optBoolean("posting")) {
        finish(if (manager.activeNotifications.any { it.tag == id && it.id == 204 }) "posted" else "uncertain")
        return
    }
    if (!shouldNotify(rule.getString("phase"), rule.getString("desired"), manual)) return
    ctx.blocked()?.let { return pause(rule, it) }
    val intent = Intent(ctx, GeoActivity::class.java).putExtra("id", id).setAction(id)
    val open = PendingIntent.getActivity(ctx, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    val builder = NotificationCompat.Builder(ctx, CHANNEL)
        .setContentTitle("Напоминание").setSmallIcon(android.R.drawable.ic_popup_reminder)
        .setContentIntent(open).setAutoCancel(true).setOnlyAlertOnce(true)
    val notification = builder.setPublicVersion(builder.build())
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setContentText(rule.getString("text")).build()
    rule.put("phase", "fired").put("posting", true)
    save()
    try {
        manager.notify(id, 204, notification)
        finish("posted")
    } catch (_: SecurityException) {
        rule.remove("posting")
        pause(rule, "notifications")
    }
}
