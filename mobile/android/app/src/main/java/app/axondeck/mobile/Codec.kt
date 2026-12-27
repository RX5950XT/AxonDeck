package app.axondeck.mobile

import java.io.ByteArrayOutputStream
import java.util.zip.Deflater
import java.util.zip.Inflater

/** 一則 JSON 訊息切段與壓縮；約定跟電腦的 `src/main/remote/codec.js` 一樣 */
object Codec {
    private const val MORE = 1
    private const val PACKED = 2
    private const val CHUNK = 48 * 1024
    private const val PACK_OVER = 512
    private const val MAX_WHOLE = 24 * 1024 * 1024

    fun pack(json: String): List<ByteArray> {
        val plain = json.toByteArray()
        val packed = plain.size > PACK_OVER
        val body = if (packed) deflate(plain) else plain
        return (body.indices step CHUNK).map { at ->
            val end = minOf(at + CHUNK, body.size)
            val flags = (if (end < body.size) MORE else 0) or (if (packed) PACKED else 0)
            byteArrayOf(flags.toByte()) + body.copyOfRange(at, end)
        }
    }

    private fun deflate(plain: ByteArray): ByteArray {
        val deflater = Deflater(4, true)
        deflater.setInput(plain)
        deflater.finish()
        return drain(deflater::deflate).also { deflater.end() }
    }

    private inline fun drain(read: (ByteArray) -> Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(32 * 1024)
        while (true) {
            val size = read(buffer)
            if (size <= 0) return out.toByteArray()
            out.write(buffer, 0, size)
            require(out.size() <= MAX_WHOLE) { "TOO_BIG" }
        }
    }

    class Unpacker {
        private val parts = ByteArrayOutputStream()

        /** 湊齊了才回整則 */
        fun take(segment: ByteArray): String? {
            require(segment.isNotEmpty() && parts.size() + segment.size <= MAX_WHOLE) { "BAD_SEGMENT" }
            parts.write(segment, 1, segment.size - 1)
            if (segment[0].toInt() and MORE != 0) return null
            val body = parts.toByteArray()
            parts.reset()
            if (segment[0].toInt() and PACKED == 0) return String(body)
            val inflater = Inflater(true)
            inflater.setInput(body)
            return String(drain(inflater::inflate)).also { inflater.end() }
        }
    }
}
