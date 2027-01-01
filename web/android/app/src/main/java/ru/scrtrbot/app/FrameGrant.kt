package ru.scrtrbot.app

/** One grant, one launch and at most ten distinct owner-approved frames. */
internal class FrameGrant {
    private var next: String? = "open"
    private val seen = mutableSetOf<String>()

    fun begin(action: String, keys: Set<String>): Boolean {
        if (action != next || !envelope.containsAll(keys)) return false
        next = null // reserve before dispatch, including on failure or timeout
        return true
    }

    fun opened() { next = "screenshot" }
    fun distinct(digest: String) = seen.add(digest)
    fun approved(forward: Boolean): Boolean {
        if (!forward || seen.size >= 10) return false
        next = "screenshot_next"
        return true
    }

    companion object {
        private val envelope = setOf("action", "target", "token", "expires", "id")
    }
}

// Accessibility labels only. No recognition engine or image input.
internal fun pricedMenuRow(text: String): Boolean =
    text.length in 1..160 && text.none { it.isISOControl() } && parseMenu(text).size == 1

// Restrict retained character boxes to sparse, opaque grayscale on white.
// Do not try to recognize glyphs or infer text from pixels.
internal fun plainGlyph(pixels: IntArray): Boolean {
    var ink = 0
    var white = 0
    for (pixel in pixels) {
        val gray = pixel and 255
        if (pixel ushr 24 != 255 || pixel ushr 8 and 255 != gray || pixel ushr 16 and 255 != gray) return false
        if (gray >= 248) white++
        if (gray < 180) ink++
    }
    return ink > 0 && white > pixels.size / 2
}
