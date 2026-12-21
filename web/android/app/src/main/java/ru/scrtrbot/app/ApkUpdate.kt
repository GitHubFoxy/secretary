package ru.scrtrbot.app

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okio.ByteString.Companion.toByteString
import java.io.InputStream
import java.io.OutputStream
import java.net.URI
import java.security.MessageDigest

internal class UpdateError(message: String) : Exception(message)

internal fun updateHost(address: String?, page: String?): HttpUrl {
    fun https(value: String?): HttpUrl {
        val uri = value?.let { runCatching { URI(it) }.getOrNull() }
        val url = value?.toHttpUrlOrNull()
        if (uri?.host == null || uri.rawUserInfo != null || url == null || !url.isHttps)
            throw UpdateError("Откройте приложение по HTTPS на выбранном Host")
        return url
    }
    val host = https(address)
    val current = https(page)
    if (host.host != current.host || host.port != current.port ||
        host.encodedPath != "/" || host.query != null || host.fragment != null
    ) throw UpdateError("Адрес страницы не совпадает с выбранным Host")
    return host
}

internal val SHA256_HEX = Regex("[0-9a-f]{64}", RegexOption.IGNORE_CASE)
private const val MAX_APK_SIZE = 150L * 1024 * 1024

internal data class ApkUpdate(val code: Long, val name: String, val sha256: String, val size: Long) {
    init {
        if (code <= 0 || name.isBlank() || !sha256.matches(SHA256_HEX) ||
            size !in 1..MAX_APK_SIZE
        ) throw UpdateError("Host вернул неверные данные обновления")
    }

    fun download(input: InputStream, output: OutputStream) {
        val hash = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        var count = 0L
        while (true) {
            val n = input.read(buffer)
            if (n == -1) break
            count += n
            if (count > size) throw UpdateError("Размер APK больше заявленного")
            hash.update(buffer, 0, n)
            output.write(buffer, 0, n)
        }
        if (count != size || !hash.digest().toByteString().hex().equals(sha256, ignoreCase = true))
            throw UpdateError("Размер или контрольная сумма APK не совпадает")
    }

    fun verify(installed: ApkIdentity, apk: ApkIdentity) {
        if (installed.id != apk.id || installed.signers.isEmpty() || installed.signers != apk.signers)
            throw UpdateError("Пакет или подпись APK не совпадает с установленным приложением")
        if (apk.code <= installed.code || apk.code != code || apk.name != name)
            throw UpdateError("Версия APK устарела или не совпадает с заявленной")
    }
}

internal data class ApkIdentity(val id: String, val code: Long, val name: String?, val signers: Set<String>)
