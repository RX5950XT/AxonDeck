package app.axondeck.mobile

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.random.Random

/** 跟電腦的連線：連中繼站、握手、收發加密訊息、斷了自己重連 */
class Link(private val computer: Computer, private val hello: () -> JSONObject, private val listener: Listener) {
    interface Listener {
        /** connecting、waiting（電腦沒開）、ready、offline（連不到中繼站）、refused（電腦不認得這支手機） */
        fun onState(state: String)
        fun onWelcome(welcome: JSONObject)
        fun onMessage(json: String)
    }

    private val sender = Executors.newSingleThreadScheduledExecutor()
    private val lock = Object()
    @Volatile private var running = true
    @Volatile private var socket: Socket? = null
    @Volatile private var send: Noise.Box? = null
    @Volatile var state = "connecting"; private set
    /** 改短時要馬上照新的間隔送：下一次還排在舊的時間的話，會先等不到回應而斷線 */
    @Volatile var pingSeconds = 50L
        set(next) {
            val shorter = next < field
            field = next
            if (shorter) enqueue { if (state == "ready" || state == "waiting") { write(PING); schedulePing() } }
        }
    private var pinger: ScheduledFuture<*>? = null
    @Volatile private var retry = RETRY_MS
    private var refusals = 0

    fun start() { thread(name = "axon-link") { run() } }

    fun stop() {
        running = false
        socket?.runCatching { close() }
        synchronized(lock) { lock.notifyAll() }
        sender.shutdown()
    }

    /** 換了網路、畫面打開：不等重試時間，現在就連 */
    fun nudge(force: Boolean = false) {
        retry = RETRY_MS
        if (force) socket?.runCatching { close() }
        synchronized(lock) { lock.notifyAll() }
    }

    fun send(json: String) {
        if (state == "ready") post(json)
    }

    private fun post(json: String) = enqueue {
        val box = send ?: return@enqueue
        for (segment in Codec.pack(json)) write(DATA, box.encrypt(segment))
    }

    private fun enqueue(work: () -> Unit) {
        if (!running) return
        try {
            sender.execute { try { work() } catch (_: IOException) { socket?.runCatching { close() } } }
        } catch (_: RejectedExecutionException) { /* 剛好在這一刻被關掉：這句本來就送不出去 */ }
    }

    private fun write(kind: Int, body: ByteArray = ByteArray(0)) {
        val out = socket?.getOutputStream() ?: return
        out.write(ByteBuffer.allocate(5 + body.size).putInt(body.size + 1).put(kind.toByte()).put(body).array())
    }

    private fun change(next: String) {
        if (state == next) return
        state = next
        listener.onState(next)
    }

    private fun run() {
        while (running) {
            val began = System.currentTimeMillis()
            try { session() } catch (error: Exception) { android.util.Log.i("AxonDeck", "連線斷了：${error.javaClass.simpleName}") } // 完整訊息裡有中繼站位址，不能印
            socket?.runCatching { close() }
            socket = null
            send = null
            pinger?.cancel(false)
            if (!running) return
            if (System.currentTimeMillis() - began > 20_000) retry = RETRY_MS
            change(if (refusals >= REFUSED_AFTER) "refused" else "offline")
            val pause = if (refusals >= REFUSED_AFTER) 60_000L else retry + Random.nextLong(400)
            retry = minOf(retry * 2, 60_000L)
            synchronized(lock) { lock.wait(pause) }
        }
    }

    private fun session() {
        if (refusals < REFUSED_AFTER) change("connecting")
        val mine = Socket()
        socket = mine
        mine.connect(InetSocketAddress(computer.host, computer.port), 10_000)
        mine.tcpNoDelay = true
        val input = DataInputStream(BufferedInputStream(mine.getInputStream(), 32 * 1024))
        var handshake: Noise.Handshake? = null
        var receive: Noise.Box? = null
        var unpacker = Codec.Unpacker()
        var heard = 0L
        var acked = 0L
        while (true) {
            mine.soTimeout = ((pingSeconds + 25) * 1000).toInt()
            val size = input.readInt()
            if (size < 1 || size > MAX_FRAME) throw IOException("BAD_FRAME")
            val kind = input.readUnsignedByte()
            val body = ByteArray(size - 1).also(input::readFully)
            when (kind) {
                HELLO -> { enqueue { write(JOIN, computer.room) }; schedulePing() }
                WAITING -> { send = null; receive = null; change("waiting") }
                LINKED -> {
                    send = null
                    receive = null
                    heard = 0
                    acked = 0
                    unpacker = Codec.Unpacker()
                    change("connecting")
                    handshake = Noise.Handshake(computer.own, computer.key, computer.psk).also { made -> enqueue { write(DATA, made.first) } }
                }
                DATA -> if (receive == null) {
                    val (out, back) = (handshake ?: throw IOException("NO_HANDSHAKE")).finish(body)
                    send = out
                    receive = back
                    handshake = null
                    post(JSONObject().put("hello", hello()).toString())
                } else {
                    val segment = receive.decrypt(body)
                    heard += segment.size
                    unpacker.take(segment)?.let(::arrive)
                    if (heard - acked > ACK_EVERY) { acked = heard; post("{\"k\":$heard}") }
                }
                REFUSED -> { if (state != "ready") refusals++; throw IOException("KICKED") }
                PONG -> {}
                else -> throw IOException("BAD_KIND")
            }
        }
    }

    private fun arrive(json: String) {
        if (json.startsWith("{\"welcome\":")) {
            refusals = 0
            state = "ready"
            listener.onWelcome(JSONObject(json).getJSONObject("welcome"))
            listener.onState("ready")
        } else listener.onMessage(json)
    }

    private fun schedulePing() {
        pinger?.cancel(false)
        pinger = sender.schedule({ try { write(PING); schedulePing() } catch (_: IOException) { socket?.runCatching { close() } } }, pingSeconds, TimeUnit.SECONDS)
    }

    private companion object {
        const val RETRY_MS = 1000L
        const val HELLO = 1
        const val JOIN = 3
        const val LINKED = 5
        const val WAITING = 6
        const val DATA = 8
        const val PING = 10
        const val PONG = 11
        const val REFUSED = 15
        const val MAX_FRAME = 65535 + 16
        const val ACK_EVERY = 64 * 1024
        const val REFUSED_AFTER = 3
    }
}
