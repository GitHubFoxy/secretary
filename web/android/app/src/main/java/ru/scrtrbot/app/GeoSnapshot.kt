package ru.scrtrbot.app

import org.json.JSONObject

fun JSONObject.placeKey() = placeKey(optString("placeId", "home"), getString("id"))

fun GeoStore.clearRules() {
    rules.keys().forEach { stop(rules.getJSONObject(it), true) }
    erase()
    drainRemovals()
}

fun GeoStore.applySnapshot(body: JSONObject, reset: Boolean = false) {
    val acked = body.getJSONArray("acked")
    val ids = (0 until acked.length()).map { acked.getString(it) }.toSet()
    for (i in events.length() - 1 downTo 0) {
        if (events.getJSONObject(i).getString("eventId") in ids) events.remove(i)
    }
    val commands = body.getJSONArray("reminders").objects().filter {
        it.optString("deviceId") == device && it.optString("placeId") in listOf("home", "office")
    }.associateBy { it.getString("id") }
    for (id in rules.keys().asSequence().toList()) {
        if (id !in commands) {
            val rule = rules.getJSONObject(id)
            rule.put("desired", "draft")
            stop(rule, true)
            if (rule.optString("placeId") == "office") data.remove(rule.placeKey())
            if (events.objects().none { it.getString("id") == id } && !rule.has("awaitRemoval")) rules.remove(id)
        }
    }
    for ((id, cmd) in commands) {
        val rule = rules.optJSONObject(id) ?: JSONObject().put("id", id)
        val rev = cmd.getLong("rev")
        val previous = rule.optLong("rev")
        if (previous > rev) continue
        val desired = cmd.getString("desired")
        val place = cmd.getLong("placeVersion")
        val key = cmd.placeKey()
        val version = data.optJSONObject(key)?.getLong("version")
        val matches = place == 0L || version == place
        val same = key == rule.placeKey() && matches
        // Resolve an interrupted notify before an incoming cancellation can remove its evidence.
        if (rule.optBoolean("posting")) deliver(rule)
        val old = rule.optString("phase")
        val phase = reconcile(old, desired, cmd.getString("observed"), same)
        if (!same) {
            stop(rule, false)
            if (rule.optString("placeId") == "office") data.remove(rule.placeKey())
            rule.remove("last")
            rule.remove("reason")
        }
        rule.put("rev", rev).put("phase", phase).put("desired", desired).put("place", place)
            .put("placeId", cmd.getString("placeId"))
        rules.put(id, rule)
        if (phase in finished || desired == "draft") {
            if (phase == "forgotten" && old != phase && matches) data.remove(key)
            if (phase == "fired" && old != phase) rule.put("posting", true)
            if (phase in delivered && !rule.has("text")) rule.put("text", cmd.getString("text"))
            if (phase == "cancelled" || phase == "forgotten") {
                stop(rule, true)
                rule.remove("text")
                if (old != phase || previous != rev) awaitRemoval(rule, phase)
            } else stop(rule, false)
            if (rule.getString("placeId") == "office") data.remove(key)
            continue
        }
        rule.put("text", cmd.getString("text"))
        if (previous != rev && rule.has("request") && !rule.optBoolean("registering")) {
            emit(rule, "registered")
            emit(rule, if (phase == "candidate") "armed" else phase)
        }
    }
    save()
    refresh(reset)
}
