package app.axondeck.mobile

import android.app.assist.AssistContent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.service.voice.VoiceInteractionSession
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import org.json.JSONArray
import org.json.JSONObject

/** 從哪個 App 都叫得出來的 Axon 面板。畫面是 `mobile/web/assist.html`，蓋在目前的 App 上面，叫出來就開始聽 */
class AssistSession(context: Context) : VoiceInteractionSession(context) {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var frame: FrameLayout
    private lateinit var web: WebView
    private var page: JavaScriptReplyProxy? = null
    private var insets = JSONObject()
    private var shown = false
    private var backOn = false
    /** Axon 正在操作手機：面板先看不見也擋不到，通話不斷 */
    private var away = false
    @Volatile private var glance: Glance? = null
    /** 叫出來之後 Axon 動過底下的 App：那一刻的畫面已經舊了 */
    @Volatile private var moved = false
    private val quit = Runnable { finish() }

    override fun onCreateContentView(): View {
        frame = FrameLayout(context)
        ViewCompat.setOnApplyWindowInsetsListener(frame) { _, all ->
            val bars = all.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val density = context.resources.displayMetrics.density
            val keyboard = all.getInsets(WindowInsetsCompat.Type.ime()).bottom
            insets = JSONObject().put("top", bars.top / density).put("bottom", maxOf(bars.bottom, keyboard) / density).put("keyboard", keyboard > 0)
            tell("native:insets", insets)
            WindowInsetsCompat.CONSUMED
        }
        openPage()
        return frame
    }

    override fun onShow(args: Bundle?, flags: Int) {
        super.onShow(args, flags)
        main.removeCallbacks(quit)
        window.window?.run { isNavigationBarContrastEnforced = false; @Suppress("DEPRECATION") run { navigationBarColor = android.graphics.Color.TRANSPARENT } }
        if (glance == null) glance = Glance(context)
        shown = true
        current = this
        AssistService.refresh()
        // 關掉「在背景保持連線」的人，這時才連
        if (App.instance.vault.computer() != null) { if (LinkService.running) LinkService.onScreen(true) else LinkService.start(context) }
        // App 本體正在講話的話換這邊講
        Ui.event("native:assist", true)
    }

    /* 系統先送畫面、再叫 onShow，也可能反過來 */
    override fun onPrepareShow(args: Bundle?, flags: Int) { super.onPrepareShow(args, flags); glance = Glance(context) }
    override fun onHandleAssist(state: AssistState) {
        if (state.index > 0) return
        glance?.words(state.assistStructure, state.assistContent?.let(AssistContent::getWebUri)?.toString())
    }
    override fun onHandleScreenshot(shot: Bitmap?) { glance?.picture(shot) }

    override fun onHide() {
        super.onHide()
        shown = false
        glance = null
        moved = false
        if (current === this) current = null
        aside(false)
        Ui.event("native:assist", false)
        AssistService.refresh()
        if (!Ui.visible) {
            LinkService.onScreen(false)
            // 面板那頁還要跟電腦說「掛斷」，晚一點再收
            if (!App.instance.vault.setting("keepLink", true)) main.postDelayed({ if (!Ui.visible && current == null) LinkService.stop(context) }, 1500)
        }
        // 短時間內再叫一次會快很多；放著不用就把記憶體還給手機
        main.postDelayed(quit, KEEP_MS)
    }

    override fun onDestroy() {
        main.removeCallbacks(quit)
        if (::web.isInitialized) { Ui.detach(this); web.destroy() }
        super.onDestroy()
    }

    override fun onBackPressed() { if (backOn) tell("native:back", null) else hide() }
    /** Axon 自己按了主畫面鍵，不是使用者要走 */
    override fun onCloseSystemDialogs() { if (!away) super.onCloseSystemDialogs() }

    override fun onComputeInsets(out: Insets) {
        super.onComputeInsets(out)
        out.contentInsets.top = frame.height
        out.touchableInsets = Insets.TOUCHABLE_INSETS_REGION
        if (away) out.touchableRegion.setEmpty() else out.touchableRegion.set(0, 0, frame.width, frame.height)
    }

    private fun aside(on: Boolean) {
        if (away == on || !::frame.isInitialized) return
        away = on
        // 設成看不見的話網頁會以為自己被收起來、聲音會停，所以只變透明
        frame.alpha = if (on) 0f else 1f
        window.window?.run { if (on) addFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) else clearFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) }
        frame.requestLayout()
    }

    /* ── 網頁 ── */

    private fun openPage() {
        web = WebHost.view(context)
        frame.addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        val assets = WebHost.assets(context)
        web.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (request.url.scheme == "data" || request.url.scheme == "blob") null
                else if (request.url.host != WebHost.HOST) WebHost.refuse()
                else if (request.url.path == "/visual") WebHost.visual(context)
                else assets.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == WebHost.HOST) return false
                if (request.isForMainFrame && request.hasGesture()) openOutside(request.url)
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                finish()
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                if (request.origin.host == WebHost.HOST && LinkService.canHear(context) && request.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))) request.grant(request.resources)
                else request.deny()
            }
        }
        WebViewCompat.addWebMessageListener(web, "axonNative", setOf(WebHost.ORIGIN)) { _, message, _, isMainFrame, reply ->
            val json = message.data
            if (!isMainFrame || json == null) return@addWebMessageListener
            if (json.startsWith("{\"i\":")) return@addWebMessageListener LinkService.send(json)
            try { handle(JSONObject(json), reply) } catch (error: Exception) { android.util.Log.e("AxonDeck", "助理面板的功能失敗", error) }
        }
        web.loadUrl("${WebHost.ORIGIN}/assets/www/assist.html")
    }

    private fun tell(event: String, payload: Any?) { page?.postMessage(JSONObject().put("e", event).put("p", payload ?: JSONObject.NULL).toString()) }

    private fun handle(message: JSONObject, reply: JavaScriptReplyProxy) {
        val args = message.optJSONArray("args") ?: JSONArray()
        when (val name = message.optString("call")) {
            "ready" -> {
                page = reply
                Ui.attach(this, reply::postMessage)
                tell("native:insets", insets)
                Ui.state(LinkService.state())
                tell("native:assist", shown)
            }
            "haptic" -> if (App.instance.vault.setting("haptics", true)) web.performHapticFeedback(if (args.optString(0) == "confirm") HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY)
            "back" -> backOn = args.optBoolean(0)
            "voice" -> LinkService.talk(args.optBoolean(0))
            "retry" -> LinkService.start(context, again = true)
            "settled" -> ControlService.current?.rest()
            "close" -> hide()
            "openApp" -> { openApp(args.optJSONObject(0)); hide() }
            "openLink" -> openOutside(Uri.parse(args.optString(0)))
            "copy" -> context.getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(android.content.ClipData.newPlainText("AxonDeck", args.optString(0)))
            "permit" -> { start(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))); hide() }
            else -> android.util.Log.w("AxonDeck", "助理面板不認得的呼叫：$name")
        }
    }

    private fun openApp(target: JSONObject?) = start(Intent(context, MainActivity::class.java).putExtra("target", target?.toString()))
    private fun openOutside(uri: Uri) { if (uri.scheme in listOf("http", "https", "mailto", "tel")) { start(Intent(Intent.ACTION_VIEW, uri)); hide() } }
    private fun start(intent: Intent) { runCatching { startAssistantActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.onFailure { android.util.Log.w("AxonDeck", "開不了", it) } }

    companion object {
        private const val KEEP_MS = 120_000L
        @Volatile private var current: AssistSession? = null
        val open get() = current != null

        /** 叫出面板那一刻的手機畫面；Axon 之後動過就重看一次 */
        fun look(): JSONObject {
            val session = current ?: throw Refused("助理面板關掉了，看不到那時候的畫面")
            val control = ControlService.current?.takeIf { App.instance.vault.setting("allow.control", false) }
            val again = { control!!.glimpse().put("now", true) }
            val seen = if (session.moved && control != null) again() else try {
                (session.glance ?: throw Refused("沒有拿到手機畫面")).answer()
            } catch (error: Refused) {
                // 系統偶爾沒把畫面交過來：使用者有開「操作手機」就自己看一次
                if (control == null) throw error
                again()
            }
            Ui.later { session.tell("native:looked", null) }
            return seen
        }

        /** 要看或操作底下的 App：面板讓開，做完再回來 */
        fun stepAside(on: Boolean) {
            val session = current ?: return
            if (on) session.moved = true
            session.main.post { session.aside(on) }
            if (on) Thread.sleep(180)
        }
    }
}
