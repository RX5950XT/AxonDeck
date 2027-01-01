package app.axondeck.mobile

import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.AssetManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import kotlin.math.max
import kotlin.math.sqrt

/**
 * 聽「Hey Axon」。只在手機上比對，聲音不存也不送出去。
 * 平常只有螢幕亮著、沒有鎖才聽。省電的喚醒晶片只有系統 App 能用，關著螢幕聽要讓處理器一直醒著，
 * 所以「鎖著時也聽」要使用者自己打開，而且預設只在充電時。別人在用麥克風時一律讓開。
 */
class WakeEar(private val context: Context, private val onHeard: () -> Unit) {
    private val main = Handler(Looper.getMainLooper())
    private val audio = context.getSystemService(AudioManager::class.java)
    private var listener: Listener? = null
    /** 載入要一秒，打開期間只載一次；同時只有一條收音會碰它 */
    private var spotter: Spotter? = null
    private val turn = Any()

    private val screen = object : BroadcastReceiver() { override fun onReceive(context: Context, intent: Intent) = refresh() }
    private val others = object : AudioManager.AudioRecordingCallback() { override fun onRecordingConfigChanged(rows: List<AudioRecordingConfiguration>) = refresh() }

    init {
        context.registerReceiver(screen, IntentFilter().apply { listOf(Intent.ACTION_SCREEN_ON, Intent.ACTION_SCREEN_OFF, Intent.ACTION_USER_PRESENT, Intent.ACTION_POWER_CONNECTED, Intent.ACTION_POWER_DISCONNECTED).forEach(::addAction) })
        audio.registerAudioRecordingCallback(others, main)
    }

    fun refresh() {
        val now = wanted()
        if (now == (listener != null)) return
        if (now) listener = Listener().also(Thread::start)
        else { listener?.quit(); listener = null; if (!App.instance.vault.setting("heyAxon", false)) unload() }
    }

    private fun unload() = kotlin.concurrent.thread { synchronized(turn) { spotter?.close(); spotter = null } }

    private fun wanted() = App.instance.vault.setting("heyAxon", false) && LinkService.canHear(context) && !AssistSession.open
        && (inUse() || evenLocked())
        && audio.mode == AudioManager.MODE_NORMAL && audio.activeRecordingConfigurations.none { it.clientAudioSessionId != listener?.session }

    private fun inUse() = context.getSystemService(PowerManager::class.java).isInteractive && !context.getSystemService(KeyguardManager::class.java).isKeyguardLocked
    private fun evenLocked() = App.instance.vault.run { setting("heyLocked", false) && (!setting("heyCharging", true) || context.getSystemService(BatteryManager::class.java).isCharging) }

    fun close() {
        listener?.quit()
        listener = null
        main.removeCallbacksAndMessages(null) // 排好的「等一下再聽」也要取消，不然收掉後麥克風又會打開
        unload()
        context.unregisterReceiver(screen)
        audio.unregisterAudioRecordingCallback(others)
    }

    private inner class Listener : Thread("hey-axon") {
        @Volatile private var over = false
        @Volatile var session = 0; private set

        fun quit() { over = true }

        override fun run() = synchronized(turn) { listen() }

        @SuppressLint("MissingPermission")
        private fun listen() {
            var mic: AudioRecord? = null
            try {
                if (over) return
                val spotter = spotter?.also(Spotter::reset) ?: Spotter(context.assets).also { spotter = it }
                val size = max(AudioRecord.getMinBufferSize(Spotter.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT), Spotter.RATE * 2)
                mic = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, Spotter.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT, size)
                session = mic.audioSessionId
                check(mic.state == AudioRecord.STATE_INITIALIZED) { "麥克風開不起來" }
                mic.startRecording()
                val part = FloatArray(Spotter.RATE / 10)
                while (!over) {
                    val got = mic.read(part, 0, part.size, AudioRecord.READ_BLOCKING)
                    check(got >= 0) { "麥克風斷了（$got）" }
                    if (spotter.hear(part, got) && !over) { over = true; main.post(onHeard) }
                }
            } catch (error: Exception) {
                android.util.Log.w("AxonDeck", "Hey Axon 沒辦法聽", error)
            } finally {
                mic?.release()
                main.post { if (listener === this) { listener = null; main.postDelayed(::refresh, RETRY_MS) } }
            }
        }
    }

    private companion object { const val RETRY_MS = 5000L }
}

/** 比對喚醒詞。收音的前處理跟電腦版一樣（`native/axondeck-studio/src/kws.rs`）：濾掉低頻、太小聲才放大 */
class Spotter(assets: AssetManager) {
    private val model = KeywordSpotter(assets, KeywordSpotterConfig(
        FeatureConfig(RATE, 80, 0f),
        OnlineModelConfig(transducer = OnlineTransducerModelConfig("kws/encoder.onnx", "kws/decoder.onnx", "kws/joiner.onnx"), tokens = "kws/tokens.txt", numThreads = 1, modelType = "zipformer2"),
        maxActivePaths = 16, keywordsFile = "kws/keywords.txt", keywordsScore = 1.8f, keywordsThreshold = 0.20f, numTrailingBlanks = 1
    ))
    private val stream = model.createStream("")
    private var lastIn = 0f
    private var lastOut = 0f
    private var floor = 0.004f
    private var gain = 1f
    private var spokeAt = 0L
    private var dirty = false

    /** @return 剛剛這一段聽到了 */
    fun hear(samples: FloatArray, size: Int): Boolean {
        var spoke = false
        for (from in 0 until size step PACKET) if (prepare(samples, from, minOf(from + PACKET, size))) spoke = true
        val now = SystemClock.elapsedRealtime()
        if (spoke) { spokeAt = now; dirty = true }
        else if (now - spokeAt > QUIET_MS) {
            // 安靜很久了：清掉重來，也不用一直算，省電
            if (dirty) { model.reset(stream); dirty = false }
            return false
        }
        stream.acceptWaveform(if (size == samples.size) samples else samples.copyOf(size), RATE)
        while (model.isReady(stream)) {
            model.decode(stream)
            if (model.getResult(stream).keyword.isNotBlank()) { model.reset(stream); return true }
        }
        return false
    }

    /** 就地處理 10 毫秒 @return 有沒有人在講話 */
    private fun prepare(samples: FloatArray, from: Int, to: Int): Boolean {
        var sum = 0f
        for (index in from until to) {
            val out = 0.969f * (lastOut + samples[index] - lastIn)
            lastIn = samples[index]
            lastOut = out
            samples[index] = out
            sum += out * out
        }
        val loud = sqrt(sum / max(1, to - from))
        val spoke = loud > max(floor * 2.2f, 0.008f)
        if (spoke) {
            val wanted = if (loud < 0.018f) (0.036f / max(loud, 0.004f)).coerceIn(1f, 2.5f) else 1f
            gain += (wanted - gain) * if (wanted < gain) 0.25f else 0.05f
        } else {
            floor = (floor * 0.98f + loud * 0.02f).coerceIn(0.001f, 0.02f)
            gain += (1f - gain) * 0.02f
        }
        if (gain > 1.01f || gain < 0.99f) for (index in from until to) samples[index] = (samples[index] * gain).coerceIn(-0.98f, 0.98f)
        return spoke
    }

    fun reset() { model.reset(stream); dirty = false }
    fun close() { stream.release(); model.release() }

    companion object {
        const val RATE = 16_000
        private const val PACKET = RATE / 100
        private const val QUIET_MS = 4000L
    }
}
