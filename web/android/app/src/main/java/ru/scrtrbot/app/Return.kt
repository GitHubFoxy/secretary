package ru.scrtrbot.app

const val HOME_RADIUS = 150f

fun initial(distance: Float, accuracy: Float): String = when {
    !accuracy.isFinite() || accuracy <= 0 || !distance.isFinite() || distance < 0 -> "unknown"
    distance + accuracy < HOME_RADIUS -> "wait_exit"
    distance - accuracy > 180 -> "armed"
    else -> "unknown"
}

fun registrationPhase(previous: String, position: String): String =
    if ((previous == "armed" || previous == "candidate") && position == "wait_exit") "missed"
    else position

data class Visit(val phase: String, val last: Long) {
    fun step(signal: String, position: String, time: Long, accelerated: Boolean = false): Visit {
        if (phase in finished || time < last) return this
        val next = when {
            time == last -> "unknown"
            signal == "exit" && position == "armed" -> "armed"
            signal == "exit" -> "unknown"
            position == "armed" && (phase == "armed" || phase == "candidate") -> "armed"
            signal == "enter" && phase == "armed" ->
                if (accelerated && position == "wait_exit") "fired" else "candidate"
            signal == "dwell" && phase == "candidate" && position == "wait_exit" -> "fired"
            else -> phase
        }
        return Visit(next, time)
    }
}

data class ExitCheck(val request: String, val boot: Int, val last: Long) {
    fun accepts(active: String, epoch: Int, latest: Long, measured: Long) =
        request == active && boot == epoch && latest == last && measured > last
}

// Enable only in controlled comparisons against DWELL until field validation.
const val RADIO_PILOT = false
fun radioMatch(enabled: Boolean = RADIO_PILOT, connected: () -> Boolean) = enabled && connected()
