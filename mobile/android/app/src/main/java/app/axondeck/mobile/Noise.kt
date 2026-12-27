package app.axondeck.mobile

import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Noise_IKpsk2_25519_AESGCM_SHA256 的手機端（發起者）。
 * 跟電腦的 `src/main/remote/noise.js` 是同一份約定，那邊用官方測試向量驗過。
 */
object Noise {
    private const val NAME = "Noise_IKpsk2_25519_AESGCM_SHA256"
    private val PROLOGUE = "axondeck-link-v1".toByteArray()
    private val EMPTY = ByteArray(0)
    private val PUBLIC_DER = hex("302a300506032b656e032100")
    private val PRIVATE_DER = hex("302e020100300506032b656e04220420")

    private fun hex(text: String) = ByteArray(text.length / 2) { text.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

    class Pair(val secret: ByteArray, val public: ByteArray)

    fun keyPair(): Pair {
        val made = KeyPairGenerator.getInstance("XDH").generateKeyPair()
        return Pair(made.private.encoded.takeLast(32).toByteArray(), made.public.encoded.takeLast(32).toByteArray())
    }

    private fun dh(pair: Pair, remote: ByteArray): ByteArray {
        val factory = KeyFactory.getInstance("XDH")
        return KeyAgreement.getInstance("XDH").run {
            init(factory.generatePrivate(PKCS8EncodedKeySpec(PRIVATE_DER + pair.secret)))
            doPhase(factory.generatePublic(X509EncodedKeySpec(PUBLIC_DER + remote)), true)
            generateSecret()
        }
    }

    private fun hash(vararg parts: ByteArray) = MessageDigest.getInstance("SHA-256").run { parts.forEach(::update); digest() }
    private fun hmac(key: ByteArray, vararg parts: ByteArray) = Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key, "HmacSHA256"))
        parts.forEach(::update)
        doFinal()
    }

    private fun hkdf(chaining: ByteArray, input: ByteArray, count: Int): List<ByteArray> {
        val temp = hmac(chaining, input)
        val out = mutableListOf<ByteArray>()
        for (index in 1..count) out += hmac(temp, out.lastOrNull() ?: EMPTY, byteArrayOf(index.toByte()))
        return out
    }

    /** 一個方向的加密狀態；計數器每則加一 */
    class Box(key: ByteArray) {
        private val key = SecretKeySpec(key, "AES")
        private var count = 0L

        private fun cipher(mode: Int, ad: ByteArray) = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, key, GCMParameterSpec(128, ByteBuffer.allocate(12).putInt(0).putLong(count).array()))
            updateAAD(ad)
        }

        fun encrypt(plain: ByteArray, ad: ByteArray = EMPTY): ByteArray = cipher(Cipher.ENCRYPT_MODE, ad).doFinal(plain).also { count++ }
        fun decrypt(sealed: ByteArray, ad: ByteArray = EMPTY): ByteArray = cipher(Cipher.DECRYPT_MODE, ad).doFinal(sealed).also { count++ }
    }

    private class State(remote: ByteArray) {
        private var h = NAME.toByteArray()
        private var ck = h
        private lateinit var box: Box

        init {
            mixHash(PROLOGUE)
            mixHash(remote)
        }

        fun mixHash(data: ByteArray) { h = hash(h, data) }
        fun mixKey(input: ByteArray) {
            val (next, key) = hkdf(ck, input, 2)
            ck = next
            box = Box(key)
        }

        fun mixKeyAndHash(input: ByteArray) {
            val (next, mix, key) = hkdf(ck, input, 3)
            ck = next
            mixHash(mix)
            box = Box(key)
        }

        fun mixEphemeral(raw: ByteArray) { mixHash(raw); mixKey(raw) }
        fun seal(plain: ByteArray) = box.encrypt(plain, h).also(::mixHash)
        fun open(sealed: ByteArray) = box.decrypt(sealed, h).also { mixHash(sealed) }
        fun split() = hkdf(ck, EMPTY, 2).map(::Box)
    }

    /** 先送 [first]，收到電腦的回覆交給 [finish] 就得到（送、收）兩把 */
    class Handshake(private val own: Pair, remote: ByteArray, private val psk: ByteArray) {
        private val ephemeral = keyPair()
        private val state = State(remote)
        val first: ByteArray

        init {
            state.mixEphemeral(ephemeral.public)
            state.mixKey(dh(ephemeral, remote))
            val sealedKey = state.seal(own.public)
            state.mixKey(dh(own, remote))
            first = ephemeral.public + sealedKey + state.seal(EMPTY)
        }

        fun finish(reply: ByteArray): kotlin.Pair<Box, Box> {
            require(reply.size == 48) { "NOISE_SHAPE" }
            val theirs = reply.copyOf(32)
            state.mixEphemeral(theirs)
            state.mixKey(dh(ephemeral, theirs))
            state.mixKey(dh(own, theirs))
            state.mixKeyAndHash(psk)
            state.open(reply.copyOfRange(32, 48))
            val (send, receive) = state.split()
            return send to receive
        }
    }
}
