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
internal class PhoneTrustStore(directory: File) {
    private val file = File(directory, "phone-trust-v1")

    fun forget() = file.delete() || !file.exists()

    fun save(grant: PhoneTrust): Boolean {
        if (!forget()) return false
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
            true
        } catch (_: IOException) {
            forget()
            false
        }
    }

    fun load(): PhoneTrust? {
        if (!file.exists()) return null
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
