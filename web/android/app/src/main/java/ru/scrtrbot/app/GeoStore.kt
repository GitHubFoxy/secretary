package ru.scrtrbot.app

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

val geoQueue = Executors.newSingleThreadExecutor()
fun uuid() = UUID.randomUUID().toString()
fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }

// All readers and writers run on geoQueue. One encrypted row commits rules and receipts together.
class GeoStore(val ctx: Context) : AutoCloseable {
    private val db = SQLiteDatabase.openOrCreateDatabase(File(ctx.noBackupFilesDir, "geo.db"), null)
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private val alias = "geo204"
    private val key by lazy {
        keys.getKey(alias, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
            generateKey()
        }
    }

    val data: JSONObject
    init {
        db.execSQL("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, payload BLOB)")
        data = db.rawQuery("SELECT payload FROM state", null).use {
            if (!it.moveToFirst()) JSONObject().put("deviceId", uuid()).put("rules", JSONObject()).put("events", JSONArray())
            else {
                val bytes = it.getBlob(0)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
                JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
            }
        }
    }
    val rules get() = data.getJSONObject("rules")
    val events get() = data.getJSONArray("events")
    val device get() = data.getString("deviceId")
    fun center(rule: JSONObject) = data.optJSONObject(rule.placeKey())
    val removals = mutableMapOf<String, String>().apply {
        data.optJSONObject("removals")?.let { saved ->
            saved.keys().forEach { put(it, saved.getString(it)) }
        }
    }

    fun save() {
        data.put("removals", JSONObject(removals))
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        db.execSQL("REPLACE INTO state VALUES(1,?)", arrayOf(cipher.iv + cipher.doFinal(data.toString().toByteArray())))
    }

    fun erase() {
        if (removals.isNotEmpty()) {
            data.keys().asSequence().toList().forEach { data.remove(it) }
            data.put("deviceId", uuid()).put("rules", JSONObject()).put("events", JSONArray())
            removals.keys.toList().forEach { removals[it] = "" }
            save()
            return
        }
        db.delete("state", null, null)
        keys.deleteEntry(alias)
    }

    fun emit(rule: JSONObject, kind: String, reason: String = "") {
        val seq = rule.optLong("seq") + 1
        rule.put("seq", seq).put("reason", reason)
        val event = JSONObject().put("eventId", uuid()).put("id", rule.getString("id"))
            .put("rev", rule.getLong("rev")).put("seq", seq).put("kind", kind)
        if (reason.isNotEmpty()) event.put("reason", reason)
        if (kind == "registered") event.put("placeVersion", center(rule)!!.getLong("version"))
        events.put(event)
    }

    override fun close() = db.close()
}
