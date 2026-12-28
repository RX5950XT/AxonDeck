package app.axondeck.mobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
    /** 最近一次清單：編號 → 中心位置 */
    @Volatile private var spots: List<Rect> = emptyList()
    private val hidePill = Runnable { removePill() }

    override fun onServiceConnected() { current = this; Ui.abilities?.invoke() }
    override fun onUnbind(intent: android.content.Intent?): Boolean { current = null; Ui.abilities?.invoke(); return super.onUnbind(intent) }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    fun observe(done: String = ""): JSONObject {
        needUnlocked()
        val screen = getSystemService(WindowManager::class.java).currentWindowMetrics.bounds
        val items = JSONArray()
        val rects = mutableListOf<Rect>()
        for (window in windows.sortedByDescending { it.layer }) if (window.root?.packageName != packageName || Ui.visible) window.root?.let { collect(it, screen, items, rects) }
        spots = rects
        val shot = capture()
        return JSONObject().put("items", items).put("done", done).put("app", rootInActiveWindow?.packageName?.toString().orEmpty()).put("jpeg", shot)
    }

    /** 鎖著時不看也不碰：點下去會變成在鎖定畫面亂按 */
    private fun needUnlocked() { if (getSystemService(KeyguardManager::class.java).isKeyguardLocked) throw Refused("手機鎖著，要使用者自己解鎖") }

    private fun collect(node: AccessibilityNodeInfo, screen: Rect, items: JSONArray, rects: MutableList<Rect>) {
        if (rects.size >= MAX_ITEMS || !node.isVisibleToUser) return
        val kind = when {
            node.isEditable -> "輸入框"
            node.isCheckable -> if (node.isChecked) "開關（開）" else "開關（關）"
            node.isClickable -> "按鈕"
            node.isScrollable -> "可捲動"
            else -> null
        }
        val box = Rect().also(node::getBoundsInScreen)
        if (kind != null && box.intersect(screen) && box.width() > 8 && box.height() > 8) {
            rects += Rect(box)
            items.put(JSONObject().put("id", rects.size).put("kind", kind).put("name", if (node.isPassword) "（密碼）" else nameOf(node))
                .put("box", JSONArray(listOf(box.left * 1000 / screen.width(), box.top * 1000 / screen.height(), box.right * 1000 / screen.width(), box.bottom * 1000 / screen.height()))))
        }
        for (index in 0 until node.childCount) node.getChild(index)?.let { collect(it, screen, items, rects) }
    }

    /** 按鈕自己常常沒有字，字在裡面的小元件 */
    private fun nameOf(node: AccessibilityNodeInfo, depth: Int = 0): String {
        val own = listOf(node.text, node.contentDescription, if (node.isEditable) node.hintText else null).firstOrNull { !it.isNullOrBlank() }?.toString()
        if (own != null) return own.replace('\n', ' ').take(80)
        if (depth >= 3) return ""
        return (0 until node.childCount).mapNotNull { node.getChild(it) }.map { nameOf(it, depth + 1) }.filter(String::isNotEmpty).joinToString(" ").take(80)
    }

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

    fun act(steps: JSONArray): JSONObject {
        if (steps.length() == 0) throw Refused("沒有給要做的動作")
        needUnlocked()
        stopped = false
        showPill()
        var count = 0
        try {
            for (index in 0 until steps.length()) {
                if (stopped) throw Refused("使用者按了停止，做到第 $count 步。等他開口再繼續")
                needUnlocked()
                step(steps.getJSONObject(index))
                count++
                Thread.sleep(350)
            }
            Thread.sleep(700)
            return observe("做完 $count 步。")
        } finally {
            main.removeCallbacks(hidePill)
            main.postDelayed(hidePill, 6000)
        }
    }

    private fun step(row: JSONObject) {
        val screen = getSystemService(WindowManager::class.java).currentWindowMetrics.bounds
        fun point(x: String, y: String): Pair<Float, Float> {
            val at = row.optInt("id", 0)
            if (at > 0 && x == "x") return spots.getOrNull(at - 1)?.let { it.exactCenterX() to it.exactCenterY() } ?: throw Refused("沒有編號 $at，先 observe 再操作")
            if (!row.has(x) || !row.has(y)) throw Refused("${row.optString("op")} 要給 id 或座標")
            return (row.getDouble(x) / 1000 * screen.width()).toFloat() to (row.getDouble(y) / 1000 * screen.height()).toFloat()
        }
        when (val op = row.getString("op")) {
            "tap" -> point("x", "y").let { (x, y) -> gesture(x, y, x, y, 60) }
            "long_press" -> point("x", "y").let { (x, y) -> gesture(x, y, x, y, 700) }
            "swipe" -> {
                val (x1, y1) = point("x1", "y1")
                val (x2, y2) = point("x2", "y2")
                gesture(x1, y1, x2, y2, row.optLong("ms", 320).coerceIn(80, 3000))
            }
            "type" -> type(row, if (row.has("id") || row.has("x")) point("x", "y") else null)
            "key" -> key(row.optString("key"))
            "wait" -> { val until = System.currentTimeMillis() + row.optLong("ms", 800).coerceIn(50, 5000); while (!stopped && System.currentTimeMillis() < until) Thread.sleep(50) }
            else -> throw Refused("不認得的動作：$op")
        }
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

    private fun type(row: JSONObject, at: Pair<Float, Float>?) {
        if (at != null) { gesture(at.first, at.second, at.first, at.second, 60); Thread.sleep(500) }
        val field = findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: throw Refused("沒有選到輸入框，先點它")
        if (field.isPassword) throw Refused("這是密碼欄，請使用者自己輸入")
        val before = if (row.optBoolean("clear") || field.isShowingHintText) "" else field.text?.toString().orEmpty()
        val text = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, before + row.optString("text")) }
        if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, text)) throw Refused("這個輸入框不讓別的程式打字")
        if (row.optBoolean("submit")) { Thread.sleep(200); field.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id) }
    }

    private fun key(name: String) {
        val action = when (name) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            "enter" -> { findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id); return }
            else -> throw Refused("不認得的按鍵：$name")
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
        main.post {
            pill?.let { getSystemService(WindowManager::class.java).removeView(it) }
            pill = null
        }
    }

    companion object {
        private const val MAX_ITEMS = 90
        private const val SHOT_WIDTH = 720
        @Volatile var current: ControlService? = null; private set
    }
}
