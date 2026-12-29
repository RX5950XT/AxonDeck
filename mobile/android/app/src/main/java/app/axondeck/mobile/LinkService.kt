package app.axondeck.mobile

import android.Manifest
import android.app.ForegroundServiceStartNotAllowedException
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import org.json.JSONObject
import java.util.concurrent.Executors

/** 前景服務：App 收到背後也保持連線，通知才收得到、電腦上的 Axon 才用得到手機 */
class LinkService : Service() {
    private var link: Link? = null
    private val worker = Executors.newCachedThreadPool()
    private val tools by lazy { PhoneTools(this) }
    private var network: Network? = null

    private val watcher = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(next: Network) {
            val switched = network != null && network != next
            network = next
            link?.nudge(switched)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        current = this
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(watcher)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            hold()
        } catch (error: ForegroundServiceStartNotAllowedException) {
            // 系統自己重開服務時不一定准；下次打開 App 會再接上
            android.util.Log.w("AxonDeck", "系統不讓服務在背景開", error)
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.getBooleanExtra("again", false) == true) unlink()
        if (link == null) connect()
        return START_STICKY
    }

    /** 正在跟 Axon 講話：服務要多掛「麥克風」，切到別的 App 系統才不會把聲音關掉 */
    @Volatile private var talking = false

    private fun hold() {
        val mic = if (talking && canHear(this)) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
        startForeground(1, status(title(link?.state)), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or mic)
    }

    private fun title(state: String?) = if (talking) "正在跟 Axon 講話" else TITLES[state] ?: "正在連電腦"

    private fun unlink() {
        link?.stop()
        link = null
        welcome = null
        tools.dropFiles()
    }

    private fun connect() {
        val computer = App.instance.vault.computer() ?: return stopSelf()
        Ui.state("connecting")
        link = Link(computer, ::hello, object : Link.Listener {
            override fun onState(state: String) {
                if (state == "refused" && App.instance.vault.pairing) return Ui.later(::giveUp)
                if (state != "ready") { welcome = null; tools.dropFiles() }
                Ui.state(state)
                getSystemService(NotificationManager::class.java).notify(1, status(title(state)))
                if (state == "ready") tellInfo()
            }
            override fun onWelcome(welcome: JSONObject) {
                App.instance.vault.confirm()
                this@LinkService.welcome = welcome
                Ui.computers()
            }
            override fun onMessage(json: String) = receive(json)
        }).also { it.pingSeconds = if (Ui.visible) 50 else 150; it.start() }
    }

    /** 新的配對碼電腦不收：退回原本那台 */
    private fun giveUp() {
        App.instance.vault.abandon()
        Ui.event("native:pairFailed", "這張配對碼過期或用過了，在電腦上按「配對新手機」再出一張。")
        if (current !== this) return
        unlink()
        if (App.instance.vault.computer() == null) { Ui.state("off"); stopSelf() } else connect()
    }

    private fun hello() = JSONObject()
        .put("install", App.instance.vault.install)
        .put("name", Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME) ?: Build.MODEL)
        .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
        .put("android", Build.VERSION.RELEASE)
        .put("app", BuildConfig.VERSION_NAME)

    /** 只有這兩種要在這裡處理，其餘整串交給畫面，不必解析 */
    private fun receive(json: String) {
        if (json.startsWith("{\"r\":")) worker.execute { serve(JSONObject(json)) }
        else {
            if (json.startsWith("{\"e\":\"notify\"")) Notices.show(this, JSONObject(json).getJSONObject("p"))
            Ui.post(json)
        }
    }

    /** 電腦上的 Axon 請手機做事 */
    private fun serve(ask: JSONObject) {
        val answer = JSONObject().put("r", ask.getString("r"))
        try {
            answer.put("v", tools.run(ask.getString("t"), ask.optJSONObject("a") ?: JSONObject()))
        } catch (error: Refused) {
            answer.put("x", JSONObject().put("code", "PHONE").put("message", error.message))
        } catch (error: Exception) {
            android.util.Log.w("AxonDeck", "手機工具失敗", error)
            answer.put("x", JSONObject().put("code", "PHONE").put("message", "手機沒做成（${error.javaClass.simpleName}）"))
        }
        link?.send(answer.toString())
    }

    /** 電量變了才說，電腦的裝置清單看得到 */
    fun tellInfo() {
        link?.send(JSONObject().put("n", "info").put("p", tools.info()).toString())
    }

    private fun status(text: String): Notification = Notification.Builder(this, "link")
        .setSmallIcon(R.drawable.ic_notice).setContentTitle(text).setOngoing(true).setShowWhen(false)
        .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)).build()

    override fun onDestroy() {
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(watcher)
        unlink()
        tools.close()
        worker.shutdownNow()
        if (current === this) { current = null; Ui.state(state()) } // 畫面還留著的話，別讓它以為還連著
        super.onDestroy()
    }

    @Volatile private var welcome: JSONObject? = null

    companion object {
        @Volatile private var current: LinkService? = null
        private val TITLES = mapOf("ready" to "已連上電腦", "waiting" to "電腦沒有開著", "offline" to "連不上，會自己重試", "connecting" to "正在連電腦", "refused" to "要重新配對")

        fun start(context: Context, again: Boolean = false) =
            context.startForegroundService(Intent(context, LinkService::class.java).putExtra("again", again))
        fun stop(context: Context) = context.stopService(Intent(context, LinkService::class.java))

        fun send(json: String) { current?.link?.send(json) }
        val running get() = current?.link != null
        /** 配對過、服務還沒起來：馬上就會連，不是「還沒配對」 */
        fun state() = current?.link?.state ?: if (App.instance.vault.computer() != null) "connecting" else "off"
        fun welcome(): JSONObject? = current?.welcome
        /** 畫面開著時勤一點，收到背後就省電 */
        fun onScreen(visible: Boolean) {
            val link = current?.link ?: return
            link.pingSeconds = if (visible) 50 else 150
            if (visible) link.nudge()
        }
        fun tellInfo() { current?.tellInfo() }

        fun canHear(context: Context) = context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        fun talk(on: Boolean) {
            val service = current ?: return
            if (service.talking == on) return
            service.talking = on
            // 剛好退到背景時系統不給掛麥克風：通話照常，只是切走後會聽不到
            runCatching { service.hold() }.onFailure { android.util.Log.w("AxonDeck", "麥克風服務掛不上去", it) }
        }
    }
}

/** 畫面在不在、怎麼把東西送過去 */
object Ui {
    private val main = Handler(Looper.getMainLooper())
    @Volatile var visible = false; private set
    /** 畫面重開時舊的那張比新的晚收：只有現在這張說的才算 */
    private var screen: Any? = null
    /** 系統權限變了，請畫面重報一次 */
    @Volatile var abilities: (() -> Unit)? = null
    /** 正在看哪個終端機／對話：那一個做完就不用再跳通知 */
    @Volatile var watching = ""
    /** App 本體與助理面板各一頁，說的話兩邊都送 */
    private val pages = java.util.concurrent.ConcurrentHashMap<Any, (String) -> Unit>()

    fun show(owner: Any) { screen = owner; visible = true }
    /** @return 真的沒有畫面了 */
    fun hide(owner: Any): Boolean {
        if (screen !== owner) return false
        visible = false
        return true
    }
    fun attach(owner: Any, send: (String) -> Unit) { pages[owner] = send }
    fun detach(owner: Any) { pages.remove(owner) }
    fun later(work: () -> Unit) { main.post(work) }
    fun post(json: String) { if (pages.isNotEmpty()) main.post { pages.values.forEach { it(json) } } }
    fun state(state: String) = post(JSONObject().put("e", "native:state").put("p", JSONObject().put("state", state).put("welcome", LinkService.welcome() ?: JSONObject.NULL)).toString())
    fun computers() = event("native:computers", App.instance.vault.computers())
    fun event(name: String, payload: Any?) = post(JSONObject().put("e", name).put("p", payload ?: JSONObject.NULL).toString())
}
