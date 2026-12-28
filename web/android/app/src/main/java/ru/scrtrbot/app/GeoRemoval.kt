package ru.scrtrbot.app

import com.google.android.gms.location.LocationServices
import org.json.JSONObject

fun GeoStore.awaitRemoval(rule: JSONObject, phase: String) {
    rule.put("awaitRemoval", phase)
    if (removed(rule.getString("id"), removals, emptySet())) acknowledgeRemoval(rule)
}

private fun GeoStore.acknowledgeRemoval(rule: JSONObject) {
    val phase = rule.remove("awaitRemoval") as? String ?: return
    if (phase == rule.optString("phase")) emit(rule, phase)
}

// Only the serialized geoQueue touches this set. A new process retries the encrypted queue.
private val inFlight = mutableSetOf<String>()

fun GeoStore.drainRemovals() {
    val batch = removals.keys - inFlight - registering
    if (batch.isEmpty()) return
    val app = ctx
    val removal = try {
        LocationServices.getGeofencingClient(app).removeGeofences(batch.toList())
    } catch (_: SecurityException) {
        // Keep the encrypted batch pending until GMS can confirm removal.
        return
    }
    inFlight.addAll(batch)
    removal.addOnCompleteListener { task ->
        geoQueue.execute {
            inFlight.removeAll(batch)
            if (!task.isSuccessful) return@execute
            GeoStore(app).use { store ->
                val owners = batch.mapNotNull { store.removals[it] }.toSet()
                for (id in owners) {
                    if (removed(id, store.removals, batch)) {
                        store.rules.optJSONObject(id)?.let { store.acknowledgeRemoval(it) }
                    }
                }
                store.removals.keys.removeAll(batch)
                store.save()
            }
        }
    }
}
