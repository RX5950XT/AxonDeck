package app.axondeck.mobile

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import android.os.SystemClock
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionListener
import android.speech.RecognitionService
import android.speech.SpeechRecognizer

/** 手機的「預設助理」：從左右下角往中間滑，或說「Hey Axon」，系統就叫出 [AssistSession] */
class AssistService : VoiceInteractionService() {
    private var ear: WakeEar? = null
    /** 鎖著時被叫的時間：很快就解鎖的話，是要用助理 */
    private var calledAt = 0L
    private val unlocked = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (calledAt > 0 && SystemClock.elapsedRealtime() - calledAt < UNLOCK_MS) show()
            calledAt = 0
        }
    }

    override fun onReady() {
        super.onReady()
        current = this
        registerReceiver(unlocked, IntentFilter(Intent.ACTION_USER_PRESENT))
        ear = WakeEar(this, ::heard).also(WakeEar::refresh)
        Ui.abilities?.invoke()
    }

    private fun heard() {
        if (!getSystemService(KeyguardManager::class.java).isKeyguardLocked) return show()
        startActivity(Intent(this, UnlockActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    private fun show() = showSession(Bundle(), VoiceInteractionSession.SHOW_WITH_ASSIST or VoiceInteractionSession.SHOW_WITH_SCREENSHOT)

    override fun onShutdown() { drop(); super.onShutdown() }
    override fun onDestroy() { drop(); super.onDestroy() }

    private fun drop() {
        if (ear != null) unregisterReceiver(unlocked)
        ear?.close()
        ear = null
        if (current === this) current = null
        Ui.abilities?.invoke()
    }

    companion object {
        @Volatile private var current: AssistService? = null
        fun chosen(context: Context) = isActiveService(context, ComponentName(context, AssistService::class.java))
        private const val UNLOCK_MS = 20_000L
        fun showOnceUnlocked() { current?.calledAt = SystemClock.elapsedRealtime() }
        /** 設定、權限或面板變了：重新決定現在要不要聽「Hey Axon」 */
        fun refresh() { Ui.later { current?.ear?.refresh() } }
    }
}

class AssistSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = AssistSession(this)
}

/**
 * 選了助理，系統會把「語音輸入」也一起換成它，別的 App 的麥克風按鈕就找過來。
 * 我們不做聽寫，原封不動轉給手機上原本的那一個。
 */
class SpeechRelay : RecognitionService() {
    private var helper: SpeechRecognizer? = null

    override fun onStartListening(intent: Intent, caller: Callback) {
        drop()
        val found = packageManager.queryIntentServices(Intent(SERVICE_INTERFACE), 0).map { ComponentName(it.serviceInfo.packageName, it.serviceInfo.name) }.filter { it.packageName != packageName }
        val other = found.minByOrNull { row -> USUAL.indexOf(row.packageName).let { if (it < 0) USUAL.size else it } }
        if (other == null) return caller.error(SpeechRecognizer.ERROR_CLIENT)
        helper = SpeechRecognizer.createSpeechRecognizer(this, other).apply {
            setRecognitionListener(Relay(caller))
            startListening(Intent(intent))
        }
    }

    override fun onStopListening(caller: Callback) { helper?.stopListening() }
    override fun onCancel(caller: Callback) { drop() }
    override fun onDestroy() { drop(); super.onDestroy() }
    private fun drop() { helper?.destroy(); helper = null }

    /** 對方的 App 可能已經關掉了，送不過去就算了 */
    private class Relay(private val caller: Callback) : RecognitionListener {
        private fun tell(work: Callback.() -> Unit) { runCatching { caller.work() }.onFailure { android.util.Log.w("AxonDeck", "語音輸入轉不過去", it) } }
        override fun onReadyForSpeech(params: Bundle?) = tell { readyForSpeech(params ?: Bundle()) }
        override fun onBeginningOfSpeech() = tell { beginningOfSpeech() }
        override fun onRmsChanged(level: Float) = tell { rmsChanged(level) }
        override fun onBufferReceived(buffer: ByteArray?) = tell { bufferReceived(buffer ?: ByteArray(0)) }
        override fun onEndOfSpeech() = tell { endOfSpeech() }
        override fun onError(code: Int) = tell { error(code) }
        override fun onResults(found: Bundle) = tell { results(found) }
        override fun onPartialResults(found: Bundle) = tell { partialResults(found) }
        override fun onEvent(type: Int, params: Bundle?) {}
    }

    private companion object {
        /** 手機上通常負責聽寫的，依序找 */
        val USUAL = listOf("com.google.android.tts", "com.google.android.googlequicksearchbox", "com.google.android.as")
    }
}
