package app.axondeck.mobile

import android.content.Context
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** 配對好的電腦 */
class Computer(val host: String, val port: Int, val room: ByteArray, val key: ByteArray, val psk: ByteArray, val name: String, val own: Noise.Pair)

/** 手機上存的東西。配對用的金鑰先用系統保管庫（Android Keystore）的鑰匙鎖起來才寫進檔案。 */
class Vault(context: Context) {
    private val prefs = context.getSharedPreferences("axondeck", Context.MODE_PRIVATE)

    /** 這次安裝的代號：重新配對時電腦才知道是同一支 */
    val install: String
        get() = prefs.getString("install", null) ?: UUID.randomUUID().toString().also { prefs.edit().putString("install", it).apply() }

    fun setting(name: String, fallback: Boolean) = prefs.getBoolean("set.$name", fallback)
    fun setSetting(name: String, on: Boolean) = prefs.edit().putBoolean("set.$name", on).apply()

    /** 正在試的新配對優先；還沒成功前，舊的那台不會被蓋掉 */
    fun computer(): Computer? = read("next") ?: read("computer")
    val pairing get() = prefs.contains("next")

    /** 新電腦認得這支手機了，才正式換過去 */
    fun confirm() {
        val next = prefs.getString("next", null) ?: return
        prefs.edit().putString("computer", next).remove("next").apply()
    }
    fun abandon() = prefs.edit().remove("next").apply()

    /** 這張配對碼用過了：系統重開 App 時會把舊的連結再送一次 */
    fun used(link: String) = prefs.getString("used", null) == mark(link)
    private fun mark(link: String) = encode(MessageDigest.getInstance("SHA-256").digest(link.trim().toByteArray()))

    private fun read(slot: String): Computer? = runCatching {
        val row = JSONObject(open(prefs.getString(slot, null) ?: return null))
        Computer(row.getString("h"), row.getInt("p"), bytes(row, "r"), bytes(row, "k"), bytes(row, "s"), row.optString("n"), Noise.Pair(bytes(row, "secret"), bytes(row, "public")))
    }.getOrNull()

    fun forget() = prefs.edit().remove("computer").remove("next").apply()

    /** 配對碼 `axondeck://pair?d=…`；格式不對就丟例外。每次配對都用新的金鑰 */
    fun pair(link: String): Computer {
        val uri = Uri.parse(link.trim())
        require(uri.scheme == "axondeck" && uri.host == "pair") { "這不是 AxonDeck 的配對碼" }
        val row = JSONObject(String(decode(uri.getQueryParameter("d") ?: "")))
        require(row.optInt("v") == 1) { "這個配對碼是比較新的版本，請更新手機的 AxonDeck" }
        require(row.optString("h").isNotBlank() && listOf("k", "s").all { bytes(row, it).size == 32 } && bytes(row, "r").size == 16 && row.getInt("p") in 1..65535) { "配對碼不完整，再掃一次" }
        val own = Noise.keyPair()
        row.put("secret", encode(own.secret)).put("public", encode(own.public))
        prefs.edit().putString("next", seal(row.toString())).putString("used", mark(link)).apply()
        return computer() ?: error("配對資料存不進手機")
    }

    private fun bytes(row: JSONObject, name: String) = decode(row.getString(name))
    private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, FLAGS)
    private fun decode(text: String) = Base64.decode(text, FLAGS)

    private fun master(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            generateKey()
        }
    }

    private fun seal(text: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, master()) }
        return encode(cipher.iv + cipher.doFinal(text.toByteArray()))
    }

    private fun open(sealed: String): String {
        val raw = decode(sealed)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, master(), GCMParameterSpec(128, raw, 0, 12)) }
        return String(cipher.doFinal(raw, 12, raw.size - 12))
    }

    private companion object {
        const val ALIAS = "axondeck"
        const val FLAGS = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
    }
}
