package ru.scrtrbot.app

import org.json.JSONObject

fun GeoStore.clearRules() {
    rules.keys().forEach { stop(rules.getJSONObject(it), true) }
    erase()
}

fun GeoStore.applySnapshot(body: JSONObject) {
    val acked = body.getJSONArray("acked")
    val ids = (0 until acked.length()).map { acked.getString(it) }.toSet()
    for (i in events.length() - 1 downTo 0) {
        if (events.getJSONObject(i).getString("eventId") in ids) events.remove(i)
    }
    val commands = body.getJSONArray("reminders").objects().filter {
        it.optString("deviceId") == device && it.optString("placeId") == "home"
    }.associateBy { it.getString("id") }
    for (id in rules.keys().asSequence().toList()) {
        if (id !in commands) {
            val rule = rules.getJSONObject(id)
            stop(rule, true)
            if (events.objects().none { it.getString("id") == id }) rules.remove(id)
        }
    }
    for ((id, cmd) in commands) {
        val rule = rules.optJSONObject(id) ?: JSONObject().put("id", id)
        val rev = cmd.getLong("rev")
        val previous = rule.optLong("rev")
        if (previous > rev) continue
        val desired = cmd.getString("desired")
        val place = cmd.getLong("placeVersion")
        val same = place == 0L || home?.getLong("version") == place
        val old = rule.optString("phase")
        val phase = reconcile(old, desired, cmd.getString("observed"), same)
        rule.put("rev", rev).put("phase", phase).put("desired", desired).put("place", place)
        rules.put(id, rule)
        if (phase in finished || desired == "draft") {
            if (phase == "forgotten" && old != phase && same) data.remove("home")
            if (phase == "fired" && old != phase) rule.put("posting", true)
            if (phase in listOf("posted", "uncertain", "fired") && !rule.has("text")) rule.put("text", cmd.getString("text"))
            if (phase == "cancelled" || phase == "forgotten") {
                stop(rule, true)
                rule.remove("text")
                if (old != phase || previous != rev) emit(rule, phase)
            } else stop(rule, false)
            continue
        }
        rule.put("text", cmd.getString("text"))
        if (!same) stop(rule, false)
        if (previous != rev && rule.has("request") && !rule.optBoolean("registering")) {
            emit(rule, "registered")
            emit(rule, if (phase == "candidate") "armed" else phase)
        }
    }
    save()
    refresh()
}
