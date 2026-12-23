package ru.scrtrbot.app

import android.Manifest.permission.*
import android.annotation.SuppressLint
import android.app.*
import android.content.*
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.location.LocationManagerCompat
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.location.*
import com.google.android.gms.tasks.CancellationTokenSource
import org.json.JSONObject

const val CHANNEL = "home_return"
fun Context.allowed(permission: String) = checkSelfPermission(permission) == 0
fun Context.boot() = Settings.Global.getInt(contentResolver, Settings.Global.BOOT_COUNT, -1)

fun Context.blocked(): String? {
    val notifications = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= 26) {
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Возвращение домой", NotificationManager.IMPORTANCE_DEFAULT))
        if (notifications.getNotificationChannel(CHANNEL).importance == 0) return "channel"
    }
    return when {
        !notifications.areNotificationsEnabled() -> "notifications"
        !allowed(ACCESS_FINE_LOCATION) -> "fine"
        Build.VERSION.SDK_INT >= 29 && !allowed(ACCESS_BACKGROUND_LOCATION) -> "background"
        !LocationManagerCompat.isLocationEnabled(getSystemService(LocationManager::class.java)) -> "location"
        GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(this) != 0 -> "gms"
        else -> null
    }
}

fun GeoStore.stop(rule: JSONObject, cancel: Boolean) {
    val request = rule.remove("request") as? String
    rule.remove("registering")
    if (request != null) LocationServices.getGeofencingClient(ctx).removeGeofences(listOf(request))
    if (cancel) ctx.getSystemService(NotificationManager::class.java).cancel(rule.getString("id"), 204)
}

fun GeoStore.pause(rule: JSONObject, reason: String) {
    stop(rule, false)
    if (rule.optString("reason") != reason) emit(rule, "paused", reason)
    save()
}

fun Location.fresh() = (SystemClock.elapsedRealtimeNanos() - elapsedRealtimeNanos) in 0..60_000_000_000L

fun JSONObject.position(fix: Location?): String {
    if (fix == null || !fix.fresh() || !fix.hasAccuracy()) return "unknown"
    val result = FloatArray(1)
    Location.distanceBetween(getDouble("lat"), getDouble("lon"), fix.latitude, fix.longitude, result)
    return initial(result[0], fix.accuracy)
}

@SuppressLint("MissingPermission")
fun Context.measure(result: (Location?) -> Unit) {
    val request = CurrentLocationRequest.Builder().setDurationMillis(10000).setMaxUpdateAgeMillis(60000)
        .setPriority(Priority.PRIORITY_HIGH_ACCURACY).build()
    LocationServices.getFusedLocationProviderClient(this)
        .getCurrentLocation(request, CancellationTokenSource().token)
        .addOnCompleteListener { result(if (it.isSuccessful) it.result else null) }
}

fun GeoStore.refresh(reset: Boolean = false) {
    var count = 0
    rules.keys().forEach { id ->
        val rule = rules.getJSONObject(id)
        val phase = rule.getString("phase")
        if (phase == "fired") deliver(rule)
        if (phase in finished || rule.optString("desired") != "active") return@forEach
        val place = rule.optLong("place")
        val reason = when {
            home == null -> "home"
            place != 0L && place != home!!.getLong("version") -> "place"
            ++count > 5 -> "limit"
            else -> ctx.blocked()
        }
        if (reason != null) pause(rule, reason)
        else if (reset || !rule.has("request") || ctx.boot() != rule.optInt("boot")) register(rule)
    }
}

@SuppressLint("MissingPermission")
private fun GeoStore.register(rule: JSONObject) {
    val center = home!!
    val id = rule.getString("id")
    if (!rule.optBoolean("registering")) stop(rule, false)
    val request = rule.optString("request").ifEmpty { uuid() }
    rule.put("request", request).put("registering", true).put("boot", ctx.boot())
        .put("last", SystemClock.elapsedRealtimeNanos())
    save()
    val fence = Geofence.Builder().setRequestId(request)
        .setCircularRegion(center.getDouble("lat"), center.getDouble("lon"), HOME_RADIUS)
        .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT or Geofence.GEOFENCE_TRANSITION_DWELL)
        .setLoiteringDelay(120000).setExpirationDuration(Geofence.NEVER_EXPIRE).build()
    val pending = PendingIntent.getBroadcast(ctx, 204, Intent(ctx, GeoReceiver::class.java),
        if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
    val app = ctx
    fun complete(success: Boolean, fix: Location?) {
        geoQueue.execute {
            GeoStore(app).use { store ->
                val current = store.rules.optJSONObject(id) ?: return@use
                if (current.optString("request") != request || !current.optBoolean("registering")) return@use
                if (!success) return@use store.pause(current, "registration")
                val position = center.position(fix)
                current.put("last", SystemClock.elapsedRealtimeNanos())
                val missed = current.optString("phase") in listOf("armed", "candidate") && position == "wait_exit"
                val phase = if (missed) "missed" else position
                current.put("phase", phase).remove("registering")
                store.emit(current, "registered")
                store.emit(current, phase)
                store.save()
            }
        }
    }
    LocationServices.getGeofencingClient(ctx).addGeofences(
        GeofencingRequest.Builder().setInitialTrigger(0).addGeofence(fence).build(), pending
    ).addOnCompleteListener {
        if (it.isSuccessful && app.allowed(ACCESS_FINE_LOCATION)) app.measure { fix -> complete(true, fix) }
        else complete(false, null)
    }
}

class GeoReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val token = goAsync()
        geoQueue.execute {
            try {
                GeoStore(context.applicationContext).use { store ->
                    if (store.rules.length() == 0) return@use
                    if (intent.action != null) return@use store.refresh(intent.action != LocationManager.MODE_CHANGED_ACTION)
                    val event = GeofencingEvent.fromIntent(intent) ?: return@use
                    if (event.hasError()) return@use store.refresh(true)
                    val signal = when (event.geofenceTransition) {
                        Geofence.GEOFENCE_TRANSITION_ENTER -> "enter"
                        Geofence.GEOFENCE_TRANSITION_EXIT -> "exit"
                        Geofence.GEOFENCE_TRANSITION_DWELL -> "dwell"
                        else -> return@use
                    }
                    val fix = event.triggeringLocation ?: return@use
                    val requests = event.triggeringGeofences.orEmpty().map { it.requestId }
                    store.rules.keys().forEach { id ->
                        val rule = store.rules.getJSONObject(id)
                        if (rule.optString("request") in requests && !rule.optBoolean("registering") &&
                            context.boot() == rule.optInt("boot")) store.transition(rule, signal, fix)
                    }
                }
            } finally { token.finish() }
        }
    }
}

private fun GeoStore.transition(rule: JSONObject, signal: String, fix: Location) {
    ctx.blocked()?.let { return pause(rule, it) }
    val center = home ?: return
    val current = Visit(rule.getString("phase"), rule.getLong("last"))
    val position = center.position(fix)
    val next = current.step(signal, position, fix.elapsedRealtimeNanos,
        signal == "enter" && position == "wait_exit" && ctx.matchesRadio(center))
    rule.put("last", next.last).put("phase", next.phase)
    if (next.phase != current.phase && next.phase != "candidate") emit(rule, next.phase)
    save()
    if (next.phase == "fired") {
        stop(rule, false)
        save()
        deliver(rule)
    }
}
