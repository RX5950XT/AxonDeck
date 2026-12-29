package app.axondeck.mobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.view.Display
import android.view.Gravity
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** 看畫面、點按、滑動、輸入。操作時畫面上方有一條提示，按了就停。 */
class ControlService : AccessibilityService() {
    private val main = Handler(Looper.getMainLooper())
    private var pill: TextView? = null
    @Volatile private var stopped = false
    /** 最近一次交出去的清單，編號從 1 開始 */
    @Volatile var seen: List<Spot> = emptyList(); private set
    /** 畫面上次有動靜的時間 */
    @Volatile private var movedAt = 0L
    private val hidePill = Runnable { removePill() }

    override fun onServiceConnected() { current = this; Ui.abilities?.invoke() }
    override fun onUnbind(intent: android.content.Intent?): Boolean { current = null; Ui.abilities?.invoke(); return super.onUnbind(intent) }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) { if (event?.packageName != packageName || Ui.visible) movedAt = SystemClock.uptimeMillis() }
    override fun onInterrupt() {}

    /** 只是看一眼：助理面板讓開，看完馬上回來 */
    fun glimpse(): JSONObject {
        AssistSession.stepAside(true)
        return try { observe() } finally { AssistSession.stepAside(false) }
    }

    private fun observe(done: String = ""): JSONObject {
        needUnlocked()
        val page = watching { settle(1500); page() }
        seen = page.spots
        return JSONObject().put("items", page.items()).put("text", page.text()).put("done", done).put("app", page.app).put("jpeg", capture())
    }

    fun page(): Page = ScreenReader(this).read()

    /** 平常只聽換頁，操作時才聽每個小變化，不然整天都在耗電 */
    private fun <T> watching(work: () -> T): T {
        listen(MOVES, 50)
        return try { work() } finally { listen(AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED, 200) }
    }

    private fun listen(types: Int, gap: Long) { serviceInfo = serviceInfo.apply { eventTypes = types; notificationTimeout = gap } }

    /** 等畫面停下來：連續 [QUIET_MS] 沒有動靜。影片、倒數這種一直在動的，等到 [most] 就不等了 */
    fun settle(most: Long = 2500) {
        val from = SystemClock.uptimeMillis()
        while (!stopped) {
            val now = SystemClock.uptimeMillis()
            if (now - from > most || now - maxOf(movedAt, from) > QUIET_MS) return
            Thread.sleep(40)
        }
    }

    /** 鎖著時不看也不碰：點下去會變成在鎖定畫面亂按 */
    private fun needUnlocked() { if (getSystemService(KeyguardManager::class.java).isKeyguardLocked) throw Refused("手機鎖著，要使用者自己解鎖") }

    private fun capture(): String {
        val wait = CountDownLatch(1)
        var encoded = ""
        main.post { pill?.visibility = android.view.View.INVISIBLE }
        Thread.sleep(60)
        takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor, object : TakeScreenshotCallback {
            override fun onSuccess(result: ScreenshotResult) {
                kotlin.concurrent.thread {
                    result.hardwareBuffer.use { buffer ->
                        val full = Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)?.copy(Bitmap.Config.ARGB_8888, false)
                        if (full != null) {
                            val small = Bitmap.createScaledBitmap(full, SHOT_WIDTH, full.height * SHOT_WIDTH / full.width, true)
                            encoded = Base64.encodeToString(ByteArrayOutputStream().also { small.compress(Bitmap.CompressFormat.JPEG, 72, it) }.toByteArray(), Base64.NO_WRAP)
                        }
                    }
                    wait.countDown()
                }
            }
            override fun onFailure(code: Int) = wait.countDown()
        })
        wait.await(5, TimeUnit.SECONDS)
        main.post { pill?.visibility = android.view.View.VISIBLE }
        return encoded
    }

    fun act(steps: JSONArray, openApp: (String) -> String): JSONObject {
        if (steps.length() == 0) throw Refused("沒有給要做的動作")
        needUnlocked()
        stopped = false
        AssistSession.stepAside(true)
        showPill()
        val run = StepRunner(this, openApp)
        try {
            watching { run.all(steps) }
            return observe(run.report()).put("found", run.found)
        } finally {
            main.removeCallbacks(hidePill)
            main.postDelayed(hidePill, 6000)
        }
    }

    /** Axon 講完了：不用再等它的下一步 */
    fun rest() { main.removeCallbacks(hidePill); hidePill.run() }

    /** 還可不可以繼續做 */
    fun check() {
        if (stopped) throw Refused("使用者按了停止。等他開口再繼續")
        needUnlocked()
    }

    /** 提示條剛好擋在要點的地方：先讓開，不然會按到自己的「停止」 */
    private fun stepAside(top: Float): Boolean {
        val view = pill ?: return false
        val at = IntArray(2).also(view::getLocationOnScreen)
        if (top > at[1] + view.height) return false
        main.post { view.visibility = android.view.View.INVISIBLE }
        Thread.sleep(120)
        return true
    }

    /** 起點跟終點一樣就是點一下 */
    fun swipe(from: Pair<Float, Float>, to: Pair<Float, Float>, ms: Long) = gesture(from.first, from.second, to.first, to.second, ms)

    private fun gesture(x1: Float, y1: Float, x2: Float, y2: Float, ms: Long) {
        val aside = stepAside(minOf(y1, y2))
        try { dispatch(x1, y1, x2, y2, ms) } finally { if (aside) main.post { pill?.visibility = android.view.View.VISIBLE } }
    }

    private fun dispatch(x1: Float, y1: Float, x2: Float, y2: Float, ms: Long) {
        val path = Path().apply { moveTo(x1, y1); if (x1 != x2 || y1 != y2) lineTo(x2, y2) }
        val wait = CountDownLatch(1)
        var done = false
        val sent = dispatchGesture(GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, ms)).build(), object : GestureResultCallback() {
            override fun onCompleted(description: GestureDescription?) { done = true; wait.countDown() }
            override fun onCancelled(description: GestureDescription?) = wait.countDown()
        }, main)
        wait.await(ms + 2000, TimeUnit.MILLISECONDS)
        if (!sent || !done) throw Refused("使用者正在碰螢幕，這一步沒做。等他開口再繼續")
    }

    fun type(row: JSONObject, at: Pair<Float, Float>?) {
        if (at != null) { swipe(at, at, 60); settle() }
        val field = findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: throw Missed("沒有選到輸入框，先點它")
        if (field.isPassword) throw Missed("這是密碼欄，請使用者自己輸入")
        val before = if (row.optBoolean("clear") || field.isShowingHintText) "" else field.text?.toString().orEmpty()
        val text = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, before + row.optString("text")) }
        if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, text)) throw Missed("這個輸入框不讓別的程式打字")
        if (row.optBoolean("submit")) { Thread.sleep(200); field.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id) }
    }

    fun key(name: String) {
        val action = when (name) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            "enter" -> { findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id); return }
            else -> throw Missed("不認得的按鍵：$name")
        }
        performGlobalAction(action)
    }

    @SuppressLint("SetTextI18n")
    private fun showPill() = main.post {
        main.removeCallbacks(hidePill)
        if (pill != null) return@post
        val density = resources.displayMetrics.density
        val view = TextView(this).apply {
            text = "Axon 正在操作　停止"
            setTextColor(Color.WHITE)
            textSize = 14f
            setPadding((18 * density).toInt(), (10 * density).toInt(), (18 * density).toInt(), (10 * density).toInt())
            background = GradientDrawable().apply { cornerRadius = 22 * density; setColor(Color.parseColor("#E6202733")) }
            setOnClickListener { stopped = true; removePill() }
        }
        val params = WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL, PixelFormat.TRANSLUCENT).apply { gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL; y = (12 * density).toInt() }
        getSystemService(WindowManager::class.java).addView(view, params)
        pill = view
    }

    /** 電腦那邊說不用做了：還沒做的步驟也不要做 */
    fun halt() { stopped = true; removePill() }

    private fun removePill() {
        AssistSession.stepAside(false)
        main.post {
            pill?.let { getSystemService(WindowManager::class.java).removeView(it) }
            pill = null
        }
    }

    companion object {
        private const val QUIET_MS = 300L
        private const val MOVES = AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED or AccessibilityEvent.TYPE_VIEW_SCROLLED or AccessibilityEvent.TYPE_WINDOWS_CHANGED
        private const val SHOT_WIDTH = 720
        @Volatile var current: ControlService? = null; private set
    }
}
