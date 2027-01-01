package ru.scrtrbot.app

// A wall-clock correction must never extend the original command's lifetime.
internal class ActionDeadline(private val expires: Long, wall: Long, elapsed: Long) {
    val timeout = (expires - wall).coerceIn(0L, 4500L)
    private val end = elapsed + timeout
    private val settleUntil = minOf(end - 200, elapsed + 2000)

    fun live(wall: Long, elapsed: Long) = wall < expires && elapsed < end

    // Only the observation may be retried, never a click or an uncertain result.
    fun canSettle(action: String, reason: String, elapsed: Long) =
        action == "inspect" && reason == "not_ready" && elapsed + 150 < settleUntil
}
