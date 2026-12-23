package ru.scrtrbot.app

const val HOME_RADIUS = 150f

fun initial(distance: Float, accuracy: Float): String = when {
    !accuracy.isFinite() || accuracy <= 0 || !distance.isFinite() || distance < 0 -> "unknown"
    distance + accuracy < HOME_RADIUS -> "wait_exit"
    distance - accuracy > 180 -> "armed"
    else -> "unknown"
}

data class Visit(val phase: String, val last: Long) {
    fun step(signal: String, position: String, time: Long, accelerated: Boolean = false): Visit {
        if (phase == "fired" || time < last) return this
        val next = when {
            time == last -> "unknown"
            signal == "exit" && position == "armed" -> "armed"
            signal == "exit" -> "unknown"
            signal == "enter" && phase == "armed" ->
                if (accelerated && position == "wait_exit") "fired" else "candidate"
            signal == "dwell" && phase == "candidate" && position == "wait_exit" -> "fired"
            else -> phase
        }
        return Visit(next, time)
    }
}
