package app.axondeck.mobile

import android.app.assist.AssistStructure
import android.content.Context
import android.graphics.Bitmap
import android.os.SystemClock
import android.text.InputType
import android.util.Base64
import android.view.View
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * 叫出助理那一刻手機上的畫面。先留在手機裡，使用者問到「這個」「畫面」時電腦才來拿，面板關掉就丟。
 * 要不要給，由系統的助理設定決定（「使用畫面上的文字」「使用螢幕截圖」）。
 */
class Glance(private val context: Context) {
    private val from = SystemClock.uptimeMillis()
    @Volatile private var app = ""
    @Volatile private var url = ""
    @Volatile private var text: String? = null
    @Volatile private var picture: Bitmap? = null
    @Volatile private var pictured = false

    /** 讀字要跟那個 App 要資料，會卡，所以另外開一條 */
    fun words(structure: AssistStructure?, web: String?) = kotlin.concurrent.thread {
        val found = StringBuilder()
        runCatching {
            app = structure?.activityComponent?.packageName?.let(::nameOf).orEmpty()
            url = web.orEmpty()
            for (index in 0 until (structure?.windowNodeCount ?: 0)) collect(structure!!.getWindowNodeAt(index).rootViewNode, found)
        }.onFailure { android.util.Log.w("AxonDeck", "助理讀不到畫面上的字", it) }
        text = found.toString()
    }

    fun picture(shot: Bitmap?) { picture = shot; pictured = true }

    private fun nameOf(id: String) = runCatching { context.packageManager.run { getApplicationLabel(getApplicationInfo(id, 0)).toString() } }.getOrDefault(id)

    private fun collect(node: AssistStructure.ViewNode, into: StringBuilder) {
        if (into.length > MAX_TEXT || node.visibility != View.VISIBLE) return
        val own = (node.text ?: node.contentDescription)?.toString()?.trim().orEmpty()
        if (own.isNotEmpty() && !isPassword(node.inputType)) into.append(own).append('\n')
        for (index in 0 until node.childCount) collect(node.getChildAt(index), into)
    }

    private fun isPassword(type: Int): Boolean {
        val kind = type and (InputType.TYPE_MASK_CLASS or InputType.TYPE_MASK_VARIATION)
        return kind in PASSWORDS
    }

    /** 字和截圖是系統晚一點才送來的，最多等到 [WAIT_MS] */
    fun answer(): JSONObject {
        while ((text == null || !pictured) && SystemClock.uptimeMillis() - from < WAIT_MS) Thread.sleep(50)
        val shot = picture
        if (shot == null && text.isNullOrBlank()) throw Refused("看不到手機畫面。那個 App 不讓人截圖，或手機「預設助理」設定裡的「使用螢幕截圖」關著")
        return JSONObject().put("app", app).put("url", url).put("text", text.orEmpty().take(MAX_TEXT)).put("jpeg", shot?.let(::jpeg).orEmpty())
    }

    private fun jpeg(shot: Bitmap): String {
        val soft = if (shot.config == Bitmap.Config.HARDWARE) shot.copy(Bitmap.Config.ARGB_8888, false) else shot
        val small = Bitmap.createScaledBitmap(soft, SHOT_WIDTH, soft.height * SHOT_WIDTH / soft.width, true)
        return Base64.encodeToString(ByteArrayOutputStream().also { small.compress(Bitmap.CompressFormat.JPEG, 78, it) }.toByteArray(), Base64.NO_WRAP)
    }

    private companion object {
        const val WAIT_MS = 2500
        const val MAX_TEXT = 4000
        const val SHOT_WIDTH = 720
        val PASSWORDS = setOf(
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD,
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD, InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
        )
    }
}
