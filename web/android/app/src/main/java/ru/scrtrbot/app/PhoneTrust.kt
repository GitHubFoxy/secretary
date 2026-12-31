package ru.scrtrbot.app

import java.io.File
import java.io.IOException

internal data class TrustedPackage(val pkg: String, val signer: String, val updated: Long)

internal data class PhoneTrust(
    val host: String, val scope: String, val remote: Boolean,
    val protocol: Int, val apps: List<TrustedPackage>
) {
    companion object {
        val digest = Regex("[0-9a-fA-F]{64}")
    }

    init {
        require(host.isNotBlank() && digest.matches(scope))
        require(protocol == 4 && apps.isEmpty() || protocol == 3 && apps.isNotEmpty())
        require(apps.map { it.pkg }.distinct().size == apps.size)
        require(apps.all { it.pkg.isNotBlank() && digest.matches(it.signer) })
    }

    fun matches(origin: String, authorization: String, resolve: (String) -> TrustedPackage?) =
        host == origin && scope == authorization && apps.all { resolve(it.pkg) == it }
}

// Main thread only. No backups, cookies, connection tokens or active all-apps target.
internal class PhoneTrustStore(directory: File, private val remove: (File) -> Boolean = File::delete) {
    companion object {
        // Also deny across Activity recreation if the filesystem stops accepting writes.
        private val revoked = mutableSetOf<File>()
    }
    private val marker = File(directory, "phone-trust-revoked")
    private val file = File(directory, "phone-trust-v1")

    private fun invalidate(): Boolean {
        revoked.add(file)
        return runCatching {
            marker.outputStream().use { it.fd.sync() }
        }.isSuccess
    }

    fun forget(): Boolean {
        invalidate()
        // Truncate independently of directory permissions, even if marker creation failed.
        return runCatching {
            if (!file.exists()) return true
            runCatching { file.outputStream().use { it.fd.sync() } }
            remove(file)
        }.getOrDefault(false)
    }

    fun save(grant: PhoneTrust): Boolean {
        if (!invalidate()) return false
        return try {
            file.outputStream().use { stream ->
                val out = java.io.DataOutputStream(stream)
                out.writeUTF(grant.host)
                out.writeUTF(grant.scope)
                out.writeBoolean(grant.remote)
                out.writeInt(grant.protocol)
                out.writeInt(grant.apps.size)
                for (app in grant.apps) {
                    out.writeUTF(app.pkg)
                    out.writeUTF(app.signer)
                    out.writeLong(app.updated)
                }
                out.flush()
                stream.fd.sync()
            }
            if (!marker.delete()) return false
            revoked.remove(file)
            true
        } catch (_: IOException) {
            forget()
            false
        }
    }

    fun load(): PhoneTrust? {
        if (file in revoked || marker.exists() || !file.exists()) return null
        return runCatching {
            java.io.DataInputStream(file.inputStream()).use { input ->
                val host = input.readUTF()
                val scope = input.readUTF()
                val remote = input.readUnsignedByte().also { require(it <= 1) } == 1
                val protocol = input.readInt()
                val count = input.readInt()
                require(count in 0..10000)
                val apps = List(count) { TrustedPackage(input.readUTF(), input.readUTF(), input.readLong()) }
                require(input.read() == -1)
                PhoneTrust(host, scope, remote, protocol, apps)
            }
        }.getOrElse { forget(); null }
    }
}

// One instance per trusted connection. Command IDs remain connection-wide in the plugin.
internal class TrustTurns {
    private val seen = mutableSetOf<java.util.UUID>()
    private var current: java.util.UUID? = null

    fun accept(value: String?, onChange: () -> Unit): Boolean {
        if (value == null || value.length != 36) return false
        val id = try { java.util.UUID.fromString(value) } catch (_: IllegalArgumentException) { return false }
        if (!id.toString().equals(value, ignoreCase = true)) return false
        if (current == id) return true
        if (!seen.add(id)) return false
        current = id
        onChange()
        return true
    }
}
