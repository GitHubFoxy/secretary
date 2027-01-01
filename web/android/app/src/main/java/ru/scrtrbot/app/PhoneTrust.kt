package ru.scrtrbot.app

import java.io.File
import java.io.IOException
import java.util.UUID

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

    // A failed unlink still needs an explicit cleanup, even when restoration is barred.
    fun remembered() = file.exists()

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
internal class TrustTurns(private val token: String) {
    private val seen = mutableSetOf<UUID>()
    @Volatile private var current: UUID? = null

    private fun parse(value: String?): UUID? {
        if (value == null || value.length != 36) return null
        val id = try { UUID.fromString(value) } catch (_: IllegalArgumentException) { return null }
        return id.takeIf { it.toString().equals(value, ignoreCase = true) }
    }

    @Synchronized fun accept(value: String?, onChange: () -> Unit): Boolean {
        val id = parse(value) ?: return false
        if (current == id) return true
        if (!seen.add(id)) return false
        current = id
        onChange()
        return true
    }

    // Invalidate on the bridge thread even if Android is blocking the UI thread.
    @Synchronized fun revoke(requestToken: String?, value: String?): Boolean {
        if (requestToken != token) return false
        val id = parse(value) ?: return false
        seen.add(id)
        if (current == id) current = null
        return true
    }

    fun idle() = current == null
    fun active(value: String?) = current?.toString()?.equals(value, ignoreCase = true) == true
}
