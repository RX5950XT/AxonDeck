package app.axondeck.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.content.Intent
import android.graphics.Color
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.PowerManager
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import com.google.mlkit.common.MlKitException
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File

/** 外殼：介面是打包在 App 裡的網頁（`mobile/web`），這裡給它連線、震動、權限這些網頁做不到的事 */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var frame: FrameLayout
    private val vault get() = App.instance.vault
    private var page: JavaScriptReplyProxy? = null
    private var backOn = false
    private var pendingTarget: JSONObject? = null
    private var pendingShare: JSONObject? = null
    private var unlocked = false
    /** 開機到現在的時間：調手機時鐘騙不過 */
    private var leftAt = 0L
    /** 正在問的那一次；離開又回來時，舊的那次晚到的「取消」不算數 */
    private var asking: CancellationSignal? = null

    private var filesWanted: ValueCallback<Array<Uri>>? = null
    private var photo: Uri? = null
    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val picked = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        filesWanted?.onReceiveValue(picked?.takeIf { it.isNotEmpty() } ?: if (result.resultCode == RESULT_OK) photo?.let { arrayOf(it) } else null)
        filesWanted = null
        photo = null
    }
    private val askPermission = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { tellAbilities() }
    /** 網頁在等麥克風的那一次 */
    private var micWanted: PermissionRequest? = null
    private val askMic = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        micWanted?.let { if (granted) it.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else it.deny() }
        micWanted = null
    }
    /** 有宣告相機權限的 App，叫系統相機之前也要先拿到權限 */
    private var openCamera: ((Boolean) -> Unit)? = null
    private val askCamera = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> openCamera?.invoke(granted); openCamera = null; tellAbilities() }
    private val back = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = Ui.event("native:back", null)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        frame = FrameLayout(this)
        setContentView(frame)
        onBackPressedDispatcher.addCallback(this, back)
        openPage()
        take(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        take(intent)
    }

    override fun onStart() {
        super.onStart()
        Ui.show(this)
        Ui.abilities = ::tellAbilities
        // 關掉「在背景保持連線」的人，離開時服務就停了
        if (LinkService.running || vault.computer() == null) LinkService.onScreen(true) else LinkService.start(this)
        lockIfNeeded()
        tellAbilities()
        Ui.event("native:visible", true)
    }

    override fun onStop() {
        super.onStop()
        leftAt = SystemClock.elapsedRealtime()
        asking?.cancel()
        asking = null
        if (!Ui.hide(this)) return
        Ui.abilities = null
        LinkService.onScreen(false)
        LinkService.tellInfo()
        Ui.event("native:visible", false)
        if (!vault.setting("keepLink", true) && !isChangingConfigurations) LinkService.stop(this)
    }

    override fun onDestroy() {
        if (!isChangingConfigurations) LinkService.talk(false)
        Ui.detach(this)
        web.destroy()
        saver.close()
        super.onDestroy()
    }

    /* ── 網頁 ── */

    @SuppressLint("SetJavaScriptEnabled")
    private fun openPage() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                textZoom = 100
                // Axon 的聲音是電腦送來才播的，不是手指按下去的那一刻
                mediaPlaybackRequiresUserGesture = false
                setSupportZoom(false)
            }
        }
        frame.addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        web.webViewClient = object : WebViewClientCompat() {
            /** 網頁不准自己上網：對話內容要是夾了外部圖片或程式，也送不出任何東西 */
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (request.url.scheme == "data" || request.url.scheme == "blob") null
                else if (request.url.host != HOST) WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                else if (request.url.path == "/visual") visual()
                else if (request.url.path?.startsWith("/shared/") == true) shared(request.url.lastPathSegment.orEmpty())
                else assets.shouldInterceptRequest(request.url)

            /** 網頁只准待在 App 裡，外面的網址交給瀏覽器 */
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == HOST) return false
                if (request.isForMainFrame && request.hasGesture()) openOutside(request.url)
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                voice(false)
                Ui.detach(this@MainActivity)
                page = null
                val shown = view.visibility
                frame.removeView(view)
                view.destroy()
                openPage()
                web.visibility = shown
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            /** 只給自己的頁面、只給麥克風 */
            override fun onPermissionRequest(request: PermissionRequest) {
                if (request.origin.host != HOST || !request.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))) return request.deny()
                if (LinkService.canHear(this@MainActivity)) return request.grant(request.resources)
                micWanted?.deny()
                micWanted = request
                askMic.launch(Manifest.permission.RECORD_AUDIO)
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) { if (micWanted === request) micWanted = null }

            override fun onShowFileChooser(view: WebView, wanted: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                filesWanted?.onReceiveValue(null)
                filesWanted = wanted
                val open = { intent: () -> Intent -> runCatching { pickFiles.launch(intent()) }.onFailure { noFiles("手機沒有可以用的相機或檔案 App") } }
                if (!params.isCaptureEnabled) open { params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) }
                else if (saver.granted(Manifest.permission.CAMERA)) open(::camera)
                else {
                    openCamera = { granted -> if (granted) open(::camera) else noFiles("要允許相機才能拍照") }
                    askCamera.launch(Manifest.permission.CAMERA)
                }
                // 已經回覆過了：再回 false，系統會再回一次而整個 App 關掉
                return true
            }
        }
        WebViewCompat.addWebMessageListener(web, "axonNative", setOf("https://$HOST")) { _, message, _, isMainFrame, reply ->
            if (!isMainFrame) return@addWebMessageListener
            val json = message.data ?: return@addWebMessageListener
            // 給電腦的整串轉過去；給手機的（call）才拆開
            if (json.startsWith("{\"i\":")) return@addWebMessageListener LinkService.send(json)
            // 手機做不到某件事時說一聲就好，不能整個 App 關掉
            try { handle(JSONObject(json), reply) } catch (error: Exception) {
                android.util.Log.e("AxonDeck", "手機功能失敗", error)
                android.widget.Toast.makeText(this, "手機沒做成（${error.javaClass.simpleName}）", android.widget.Toast.LENGTH_LONG).show()
            }
        }
        ViewCompat.setOnApplyWindowInsetsListener(frame) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            // 鍵盤打開時把整個網頁往上縮，輸入框才不會被蓋住
            frame.setPadding(0, 0, 0, keyboard)
            Ui.event("native:insets", insetsOf(bars.top, if (keyboard > 0) 0 else bars.bottom, keyboard > 0))
            last = insetsOf(bars.top, if (keyboard > 0) 0 else bars.bottom, keyboard > 0)
            WindowInsetsCompat.CONSUMED
        }
        web.loadUrl("https://$HOST/assets/www/index.html")
    }

    private var last = JSONObject()
    private fun insetsOf(top: Int, bottom: Int, keyboard: Boolean): JSONObject {
        val density = resources.displayMetrics.density
        return JSONObject().put("top", top / density).put("bottom", bottom / density).put("keyboard", keyboard)
    }

    /** Axon 畫的圖放在這個框：可以跑程式但完全沒有網路（跟電腦版 `axon/visual.js` 同一套規矩） */
    private fun visual() = WebResourceResponse("text/html", "utf-8", 200, "OK", mapOf("Content-Security-Policy" to VISUAL_POLICY, "Cache-Control" to "no-store"),
        assets.open("www/visual.html"))

    private fun shared(name: String): WebResourceResponse {
        val file = File(sharedDir(), File(name).name)
        return if (file.isFile) WebResourceResponse(null, null, file.inputStream()) else WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
    }

    private fun sharedDir() = File(cacheDir, "shared").apply { mkdirs() }

    private fun camera(): Intent {
        val folder = File(cacheDir, "camera").apply { mkdirs() }
        folder.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > DAY_MS }?.forEach { it.delete() }
        val file = File(folder, "photo-${System.currentTimeMillis()}.jpg")
        photo = FileProvider.getUriForFile(this, "$packageName.files", file)
        return Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, photo).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    }

    /** 沒選成：一定要回網頁一聲，不然下次按不動 */
    private fun noFiles(why: String) {
        filesWanted?.onReceiveValue(null)
        filesWanted = null
        photo = null
        android.widget.Toast.makeText(this, why, android.widget.Toast.LENGTH_LONG).show()
    }

    private fun openOutside(uri: Uri) {
        if (uri.scheme !in listOf("http", "https", "mailto", "tel")) return
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
    }

    /* ── 網頁叫手機做的事：`{ call, id, args }` ── */

    private fun handle(message: JSONObject, reply: JavaScriptReplyProxy) {
        val args = message.optJSONArray("args") ?: JSONArray()
        when (val name = message.optString("call")) {
            "ready" -> {
                page = reply
                Ui.attach(this, reply::postMessage)
                Ui.event("native:insets", last)
                Ui.computers()
                Ui.state(LinkService.state())
                tellAbilities()
                pendingTarget?.let { Ui.event("native:target", it) }
                pendingShare?.let { Ui.event("native:shared", it) }
                pendingTarget = null
                pendingShare = null
            }
            "haptic" -> haptic(args.optString(0))
            "back" -> { backOn = args.optBoolean(0); back.isEnabled = backOn }
            "bars" -> bars(args.optBoolean(0))
            "watching" -> { Ui.watching = args.optString(0); if (Ui.watching.isNotEmpty()) Notices.clear(this, Ui.watching) }
            "scan" -> scan()
            "pair" -> pair(args.optString(0))
            "use" -> { vault.use(args.optString(0)); relink() }
            "rename" -> { vault.rename(args.optString(0), args.optString(1)); Ui.computers() }
            "forget" -> if (vault.forget(args.optString(0))) relink() else Ui.computers()
            "retry" -> LinkService.start(this, again = true)
            "set" -> { vault.setSetting(args.getString(0), args.getBoolean(1)); applySetting(args.getString(0), args.getBoolean(1)) }
            "permit" -> permit(args.optString(0))
            "voice" -> voice(args.optBoolean(0))
            "openLink" -> openOutside(Uri.parse(args.optString(0)))
            "share" -> startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, args.optString(0)), null))
            "copy" -> getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(android.content.ClipData.newPlainText("AxonDeck", args.optString(0)))
            "savePart" -> savePart(args.getJSONObject(0))
            else -> android.util.Log.w("AxonDeck", "不認得的呼叫：$name")
        }
    }

    /** 換了一台電腦：舊那台的通知點下去找不到對話，先收掉 */
    private fun relink() {
        Notices.clearAll(this)
        Ui.computers()
        if (vault.computer() != null) return LinkService.start(this, again = true).let {}
        LinkService.stop(this)
        Ui.state("off")
    }

    private val saver by lazy { PhoneTools(this) }

    /** 跟 Axon 講話時螢幕不要自己關；切到別的 App 也要繼續聽得到 */
    private fun voice(on: Boolean) {
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        LinkService.talk(on)
    }

    /** 從電腦抓來的檔案存進「下載」；一段一段來（一次整份，大檔會把記憶體吃光），存好一段才回報、網頁才給下一段 */
    private fun savePart(row: JSONObject) = kotlin.concurrent.thread {
        val answer = JSONObject().put("key", row.optInt("key"))
        var id = row.optString("id")
        try {
            if (id.isEmpty()) id = saver.fileBegin(row.optString("name"))
            saver.filePart(id, Base64.decode(row.optString("data"), Base64.DEFAULT))
            answer.put("id", id)
            if (row.optBoolean("last")) answer.put("name", saver.fileEnd(id))
        } catch (error: Exception) {
            android.util.Log.w("AxonDeck", "檔案存不進去", error)
            saver.fileDrop(id)
            answer.put("error", (error as? Refused)?.message ?: "手機沒有存成，再試一次。")
        }
        Ui.event("native:saved", answer)
    }

    private fun haptic(kind: String) {
        if (!vault.setting("haptics", true)) return
        web.performHapticFeedback(when (kind) {
            "confirm" -> HapticFeedbackConstants.CONFIRM
            "reject" -> HapticFeedbackConstants.REJECT
            "tick" -> HapticFeedbackConstants.CLOCK_TICK
            "long" -> HapticFeedbackConstants.LONG_PRESS
            "edge" -> HapticFeedbackConstants.GESTURE_END
            else -> HapticFeedbackConstants.VIRTUAL_KEY
        })
    }

    private var lightBars = false

    /** 啟動畫面收掉時系統會改回它自己的深色字，拿到焦點後再設一次 */
    override fun onWindowFocusChanged(focused: Boolean) {
        super.onWindowFocusChanged(focused)
        if (focused) bars(lightBars)
    }

    /** 亮色主題時狀態列要用深色字 */
    private fun bars(light: Boolean) {
        lightBars = light
        WindowCompat.getInsetsController(window, web).apply { isAppearanceLightStatusBars = light; isAppearanceLightNavigationBars = light }
    }

    private fun scan() {
        GmsBarcodeScanning.getClient(this, GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).enableAutoZoom().build()).startScan()
            .addOnSuccessListener { it.rawValue?.let(::pair) }
            .addOnFailureListener { error ->
                when ((error as? MlKitException)?.errorCode) {
                    // 掃碼畫面按系統的返回，套件回的是 INTERNAL 而不是 CANCELLED
                    MlKitException.CODE_SCANNER_CANCELLED, MlKitException.INTERNAL -> android.util.Log.i("AxonDeck", "掃碼沒有結果：${error.message}")
                    MlKitException.CODE_SCANNER_UNAVAILABLE -> Ui.event("native:pairFailed", "手機正在下載掃碼功能，等一下再按一次。")
                    else -> {
                        android.util.Log.w("AxonDeck", "掃碼打不開", error)
                        Ui.event("native:pairFailed", "相機掃描打不開，改用貼上配對碼。")
                    }
                }
            }
    }

    /** 配對連結可能是別的 App 或網頁丟來的：接上陌生電腦等於把手機功能交出去，一定要本人點頭 */
    private fun askPair(code: String) {
        android.app.AlertDialog.Builder(this).setTitle("跟這台電腦配對？").setMessage("只有剛剛在自己的電腦上按了「配對新手機」才按配對。配對後，那台電腦就能傳訊息給這支手機，也能用你打開的手機功能。")
            .setPositiveButton("配對") { _, _ -> pair(code) }.setNegativeButton("取消", null).show()
    }

    private fun pair(code: String) {
        try {
            vault.pair(code)
        } catch (error: Exception) {
            android.util.Log.w("AxonDeck", "配對碼用不了", error)
            Ui.event("native:pairFailed", if (error is IllegalArgumentException && error.message?.contains("配對") == true) error.message else "配對碼不對，再試一次。")
            return
        }
        LinkService.start(this, again = true)
        askPermission.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
    }

    /* ── 權限與手機自己的設定 ── */

    private fun applySetting(name: String, on: Boolean) {
        if (name == "secure") secure(on)
        tellAbilities()
    }

    private fun secure(on: Boolean) = if (on) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)

    private fun permit(what: String) {
        when (what) {
            "control" -> startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            "notices" -> startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS).putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, android.content.ComponentName(this, NoticeService::class.java).flattenToString()))
            "notify" -> askPermission.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
            "locationAlways" -> askPermission.launch(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
            "media" -> startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")))
            "usage" -> startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS, Uri.parse("package:$packageName")))
            // 兩種權限在兩個設定頁；給了第一個回來，再按一次給第二個
            "system" -> startActivity(if (Settings.System.canWrite(this)) Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS) else Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, Uri.parse("package:$packageName")))
            "battery" -> @SuppressLint("BatteryLife") startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            "app" -> startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            else -> PhoneTools.ASKS[what]?.let { askPermission.launch(it.toTypedArray()) }
        }
    }

    private fun tellAbilities() {
        val groups = JSONArray(PhoneTools.NAMES.map { (id, name) ->
            JSONObject().put("id", id).put("name", name).put("on", vault.setting("allow.$id", id in PhoneTools.OPEN)).put("ready", saver.ready(id))
        })
        Ui.event("native:abilities", JSONObject().put("groups", groups)
            .put("notify", saver.granted(Manifest.permission.POST_NOTIFICATIONS)).put("locationAlways", saver.granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
            .put("battery", getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName))
            .put("canLock", getSystemService(KeyguardManager::class.java).isDeviceSecure)
            .put("device", "${Build.MODEL}，Android ${Build.VERSION.RELEASE}").put("version", BuildConfig.VERSION_NAME)
            .put("settings", JSONObject(SETTINGS.mapValues { (name, fallback) -> vault.setting(name, fallback) })))
    }

    /* ── 開 App 要先解鎖 ── */

    private fun lockIfNeeded() {
        secure(vault.setting("secure", false))
        // 手機後來拿掉螢幕鎖的話沒有東西可以驗，擋著就永遠打不開
        val locked = vault.setting("lock", false) && getSystemService(KeyguardManager::class.java).isDeviceSecure
        if (!locked || (unlocked && SystemClock.elapsedRealtime() - leftAt < 60_000)) { web.visibility = View.VISIBLE; return }
        unlocked = false
        web.visibility = View.INVISIBLE
        val mine = CancellationSignal().also { asking = it }
        BiometricPrompt.Builder(this).setTitle("打開 AxonDeck").setAllowedAuthenticators(Authenticators.BIOMETRIC_WEAK or Authenticators.DEVICE_CREDENTIAL).build()
            .authenticate(mine, mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) { asking = null; unlocked = true; web.visibility = View.VISIBLE }
                override fun onAuthenticationError(code: Int, text: CharSequence) { if (asking === mine) moveTaskToBack(true) }
            })
    }

    /* ── 從外面進來的：配對碼、通知、別的 App 分享 ── */

    private fun take(intent: Intent) {
        if (intent.action == Intent.ACTION_VIEW && intent.data?.scheme == "axondeck" && !vault.used(intent.data.toString())) askPair(intent.data.toString())
        intent.getStringExtra("target")?.let { runCatching { JSONObject(it) }.getOrNull() }?.let { deliver("native:target", it) { row -> pendingTarget = row } }
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) receiveShare(intent)
        setIntent(Intent())
    }

    private fun deliver(event: String, row: JSONObject, keep: (JSONObject) -> Unit) = if (page != null) Ui.event(event, row) else keep(row)

    private fun receiveShare(intent: Intent) {
        val streams = if (intent.action == Intent.ACTION_SEND) listOfNotNull(intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)) else intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        val text = intent.getStringExtra(Intent.EXTRA_TEXT).orEmpty()
        kotlin.concurrent.thread {
            sharedDir().listFiles()?.forEach { it.delete() }
            val files = streams.filter { it.scheme == "content" }.take(10).mapIndexedNotNull { index, uri -> runCatching { copyShared(uri, index) }.onFailure { android.util.Log.w("AxonDeck", "分享的檔案讀不到", it) }.getOrNull() }
            runOnUiThread { deliver("native:shared", JSONObject().put("text", text).put("files", JSONArray(files)).put("lost", streams.size - files.size)) { row -> pendingShare = row } }
        }
    }

    private fun copyShared(uri: Uri, index: Int): JSONObject {
        val (name, size) = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) to it.getLong(1) else null } ?: (null to 0L)
        require(size <= MAX_SHARE) { "TOO_BIG" }
        val file = File(sharedDir(), "$index-${System.currentTimeMillis()}")
        (contentResolver.openInputStream(uri) ?: error("NO_STREAM")).use { input -> file.outputStream().use(input::copyTo) }
        return JSONObject().put("url", "https://$HOST/shared/${file.name}").put("name", name ?: "檔案").put("type", contentResolver.getType(uri).orEmpty())
    }

    private companion object {
        const val DAY_MS = 24 * 60 * 60 * 1000L
        const val MAX_SHARE = 200L * 1024 * 1024
        const val HOST = "appassets.androidplatform.net"
        const val VISUAL_POLICY = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'"
        val SETTINGS = mapOf("haptics" to true, "keepLink" to true, "noticeWork" to true, "noticeAxon" to true, "lock" to false, "secure" to false)
    }
}
