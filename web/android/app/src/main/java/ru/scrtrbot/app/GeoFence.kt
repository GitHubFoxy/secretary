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
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Геонапоминания", NotificationManager.IMPORTANCE_DEFAULT))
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
    if (request != null) removals[request] = rule.getString("id")
    if (cancel) ctx.getSystemService(NotificationManager::class.java).cancel(rule.getString("id"), 204)
}

fun GeoStore.pause(rule: JSONObject, reason: String) {
    stop(rule, false)
    val rev = rule.getLong("rev")
    if (needsPauseEvent(rev, reason, rule.optLong("pausedRev"), rule.optString("reason"))) {
        rule.put("pausedRev", rev)
        emit(rule, "paused", reason)
    }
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
fun Context.measure(maxAge: Long = 60000, result: (Location?) -> Unit) {
    val request = CurrentLocationRequest.Builder().setDurationMillis(10000).setMaxUpdateAgeMillis(maxAge)
        .setPriority(Priority.PRIORITY_HIGH_ACCURACY).build()
    val task = try {
        LocationServices.getFusedLocationProviderClient(this)
            .getCurrentLocation(request, CancellationTokenSource().token)
    } catch (_: SecurityException) {
        return result(null)
    }
    task.addOnCompleteListener { result(if (it.isSuccessful) it.result else null) }
}

// A persisted "registering" without an in-process task is an interrupted registration.
val registering = mutableSetOf<String>()

fun GeoStore.refresh(reset: Boolean = false) {
    var count = 0
    rules.keys().forEach { id ->
        val rule = rules.getJSONObject(id)
        val phase = rule.getString("phase")
        if (phase in finished || rule.optString("desired") != "active") {
            // Recover an older snapshot saved between reserving delivery and retiring the fence.
            if (rule.has("request")) {
                stop(rule, false)
                save()
            }
            if (phase == "fired") deliver(rule)
            return@forEach
        }
        val place = rule.optLong("place")
        val center = center(rule)
        val reason = when {
            center == null -> rule.optString("placeId", "home")
            place != 0L && place != center.getLong("version") -> "place"
            ++count > 5 -> "limit"
            else -> ctx.blocked()
        }
        if (reason != null) pause(rule, reason)
        else if (reset || !rule.has("request") || ctx.boot() != rule.optInt("boot") ||
            rule.optBoolean("registering") && rule.optString("request") !in registering) register(rule)
    }
    drainRemovals()
}

fun Context.fenceIntent(flags: Int): PendingIntent? {
    val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
    return PendingIntent.getBroadcast(this, 204, Intent(this, GeoReceiver::class.java), mutable or flags)
}

@SuppressLint("MissingPermission")
private fun GeoStore.register(rule: JSONObject) {
    val center = center(rule)!!
    val id = rule.getString("id")
    if (!rule.optBoolean("registering") || ctx.boot() != rule.optInt("boot")) stop(rule, false)
    val request = rule.optString("request").ifEmpty { uuid() }
    if (!registering.add(request)) return
    rule.put("request", request).put("registering", true).put("boot", ctx.boot())
        .put("last", SystemClock.elapsedRealtimeNanos())
    save()
    val fence = Geofence.Builder().setRequestId(request)
        .setCircularRegion(center.getDouble("lat"), center.getDouble("lon"), HOME_RADIUS)
        .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT or Geofence.GEOFENCE_TRANSITION_DWELL)
        .setLoiteringDelay(120000).setExpirationDuration(Geofence.NEVER_EXPIRE).build()
    val pending = ctx.fenceIntent(0)!!
    val app = ctx
    fun complete(success: Boolean, fix: Location?) {
        geoQueue.execute {
            GeoStore(app).use { store ->
                registering.remove(request)
                store.drainRemovals()
                val current = store.rules.optJSONObject(id) ?: return@use
                if (current.optString("request") != request || !current.optBoolean("registering")) return@use
                val blocked = app.blocked()
                if (!success || blocked != null) {
                    store.pause(current, blocked ?: "registration")
                    store.drainRemovals()
                    return@use
                }
                store.finishRegistration(current, center.position(fix))
            }
        }
    }
    val task = try {
        LocationServices.getGeofencingClient(ctx).addGeofences(
            GeofencingRequest.Builder().setInitialTrigger(0).addGeofence(fence).build(), pending
        )
    } catch (_: SecurityException) {
        return complete(false, null)
    }
    task.addOnCompleteListener {
        if (it.isSuccessful && app.allowed(ACCESS_FINE_LOCATION)) app.measure { fix -> complete(true, fix) }
        else complete(false, null)
    }
}

private fun GeoStore.finishRegistration(rule: JSONObject, position: String) {
    val phase = registrationPhase(rule.getString("phase"), position)
    rule.put("last", SystemClock.elapsedRealtimeNanos()).put("phase", phase).remove("registering")
    emit(rule, "registered")
    emit(rule, phase)
    save()
}

class GeoReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val token = goAsync()
        geoQueue.execute {
            try {
                GeoStore(context.applicationContext).use { store ->
                    store.drainRemovals()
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
                        if (rule.optString("request") in requests && context.boot() == rule.optInt("boot")) {
                            store.transition(rule, signal, fix)
                        }
                    }
                }
            } finally { token.finish() }
        }
    }
}

private fun GeoStore.transition(rule: JSONObject, signal: String, fix: Location) {
    if (rule.getString("phase") in finished || rule.optString("desired") != "active") return
    ctx.blocked()?.let {
        pause(rule, it)
        drainRemovals()
        return
    }
    val center = center(rule) ?: return
    val current = Visit(rule.getString("phase"), rule.getLong("last"))
    val position = center.position(fix)
    if (rule.optBoolean("registering")) {
        // A matching GMS event proves registration survived process death. Use it only as a baseline.
        if (rule.getString("request") !in registering && fix.elapsedRealtimeNanos > current.last && fix.fresh()) {
            finishRegistration(rule, position)
        }
        return
    }
    val next = current.step(signal, position, fix.elapsedRealtimeNanos,
        signal == "enter" && position == "wait_exit" && radioMatch { ctx.matchesRadio(center) })
    rule.put("last", next.last).put("phase", next.phase)
    if (next.phase != current.phase && next.phase != "candidate") emit(rule, next.phase)
    if (next.phase == "fired") stop(rule, false)
    save()
    if (next.phase == "fired") {
        drainRemovals()
        deliver(rule)
    } else if (signal == "exit" && position == "unknown" && fix.fresh() && next.last > current.last) {
        checkExit(rule)
    }
}

private fun GeoStore.checkExit(rule: JSONObject) {
    val check = ExitCheck(rule.getString("request"), rule.getInt("boot"), rule.getLong("last"))
    val id = rule.getString("id")
    val app = ctx
    app.measure(maxAge = 0) { fix ->
        if (fix == null) return@measure
        geoQueue.execute {
            GeoStore(app).use { store ->
                val active = store.rules.optJSONObject(id) ?: return@use
                if (!check.accepts(active.optString("request"), app.boot(), active.optLong("last"), fix.elapsedRealtimeNanos)) return@use
                if (active.optInt("boot") != check.boot || store.center(active)?.position(fix) != "armed") return@use
                store.transition(active, "exit", fix)
            }
        }
    }
}
