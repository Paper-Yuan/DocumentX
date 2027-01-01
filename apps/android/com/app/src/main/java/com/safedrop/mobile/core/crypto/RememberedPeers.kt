package com.safedrop.mobile.core.crypto

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import javax.crypto.SecretKey

/** Only reconnect credentials are persisted. If KeyStore is unavailable, use normal PIN pairing. */
object RememberedPeers {
    data class Entry(val id: String, val secret: String)
    private const val TTL = 90L * 86400000
    private val hex = Regex("[a-f0-9]{64}")
    private var storage: android.content.SharedPreferences? = null

    private fun prefs(context: Context) = storage ?: EncryptedSharedPreferences.create(
        context.applicationContext, "safedrop_trust",
        MasterKey.Builder(context.applicationContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    ).also { storage = it }

    @Synchronized
    fun load(context: Context, name: String): Entry? = runCatching {
        val row = prefs(context).getString(name, null)?.split(':') ?: return null
        if (row.size != 3 || row[0].toLong() <= System.currentTimeMillis() ||
            !hex.matches(row[1]) || !hex.matches(row[2])) return null
        Entry(row[1], row[2])
    }.getOrNull()

    @Synchronized
    fun save(context: Context, engine: CryptoEngine, key: SecretKey, sid: String,
             endpoint: String? = null, expectedId: String? = null): String? = runCatching {
        val id = engine.bytesToHex(engine.clientProof(key, "trust-id:$sid")).lowercase()
        if (endpoint != null && expectedId != id) return null
        val secret = engine.bytesToHex(engine.serverProof(key, "trust-key:$sid")).lowercase()
        val name = endpoint ?: "in:$id"
        val store = prefs(context)
        val edit = store.edit()
        val now = System.currentTimeMillis()
        val rows = store.all.filterKeys { it != name }.entries.sortedByDescending {
            it.value.toString().substringBefore(':').toLongOrNull() ?: 0L
        }
        rows.drop(31).forEach { edit.remove(it.key) }
        if (edit.putString(name, "${now + TTL}:$id:$secret").commit()) id else null
    }.getOrNull()

    @Synchronized
    fun clear(context: Context) = runCatching { prefs(context).edit().clear().commit() }.getOrDefault(false)
}
