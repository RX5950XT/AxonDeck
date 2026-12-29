package app.axondeck.mobile

import android.accessibilityservice.AccessibilityService
import android.graphics.Rect
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject

/** 畫面上按得到的一個東西 */
class Spot(val node: AccessibilityNodeInfo, val kind: String, val name: String, val box: Rect) {
    /** 清單裡同一種的東西，元件、代號、左邊界與寬度都一樣 */
    val shape = listOf(node.className, node.viewIdResourceName, box.left / 8, box.width() / 8).joinToString("|")
    val isSwitch = node.isCheckable
    /** 開關按過以後「開」「關」會換，比對時不看 */
    val sort = if (isSwitch) "開關" else kind
}

/** 畫面上看得到的一段字 */
data class Words(val text: String, val box: Rect)

/** 某一刻的畫面：按得到的、看得到的字、是哪個 App */
class Page(val spots: List<Spot>, val words: List<Words>, val app: String, val screen: Rect) {
    /** 兩個畫面一不一樣 */
    val mark = (spots.map { listOf(it.kind, it.name, it.box) } + words + app).hashCode()

    fun items(): JSONArray {
        val list = JSONArray()
        spots.forEachIndexed { index, spot -> list.put(JSONObject().put("id", index + 1).put("kind", spot.kind).put("name", spot.name).put("box", share(spot.box))) }
        return list
    }

    private fun share(box: Rect) = JSONArray(listOf(box.left * 1000 / screen.width(), box.top * 1000 / screen.height(), box.right * 1000 / screen.width(), box.bottom * 1000 / screen.height()))

    /** 清單上沒有的字：價錢、說明、訊息內容 */
    fun text(): String {
        val named = spots.map { it.name }
        return words.map { it.text }.filter { line -> named.none { line in it } }.distinct().joinToString("\n").take(MAX_TEXT)
    }

    /** 上面寫著這些字的地方：完全一樣的優先，再來是包含的（字越少的越準），按得到的排前面 */
    fun match(wanted: String): List<Words> {
        val need = plain(wanted)
        if (need.isEmpty()) return emptyList()
        val all = spots.filter { it.kind != LIST }.map { Words(it.name, it.box) } + words
        val same = all.filter { plain(it.text) == need }
        return (same.ifEmpty { all.filter { need in plain(it.text) }.sortedBy { it.text.length } }).distinctBy { it.box }
    }

    /** 可以上下捲的地方，大的排前面；左右滑的相簿、分頁不算 */
    fun lists(): List<AccessibilityNodeInfo> = spots.filter { spot ->
        val grid = spot.node.collectionInfo
        spot.node.isScrollable && spot.box.height() > screen.height() / 4 && !SIDEWAYS.containsMatchIn(spot.node.className ?: "") && !(grid != null && grid.rowCount == 1 && grid.columnCount > 1)
    }.sortedByDescending { it.box.width() * it.box.height() }.map { it.node }

    companion object {
        const val LIST = "可捲動"
        private const val MAX_TEXT = 1500
        private val SIDEWAYS = Regex("Horizontal|ViewPager")
        fun plain(text: String) = text.lowercase().filterNot(Char::isWhitespace)
    }
}

/** 把現在的畫面讀成 [Page] */
class ScreenReader(private val service: AccessibilityService) {
    private val spots = mutableListOf<Spot>()
    private val words = mutableListOf<Words>()
    private val screen = service.getSystemService(WindowManager::class.java).currentWindowMetrics.bounds

    fun read(): Page {
        service.clearCache()
        for (window in service.windows.sortedByDescending { it.layer }) {
            // 自己的「停止」提示條、螢幕鍵盤（打字用 type，一顆一顆鍵會把清單塞滿）
            if (window.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY || window.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD || isBar(window)) continue
            val root = window.getRoot(AccessibilityNodeInfo.FLAG_PREFETCH_DESCENDANTS_HYBRID) ?: continue
            if (root.packageName != service.packageName || Ui.visible) visit(root)
        }
        return Page(spots, words, service.rootInActiveWindow?.packageName?.toString().orEmpty(), screen)
    }

    /** 最上面的時間電量、最下面的導覽列：時間每分鐘會變，會誤以為畫面有反應 */
    private fun isBar(window: AccessibilityWindowInfo): Boolean = window.type == AccessibilityWindowInfo.TYPE_SYSTEM && Rect().also(window::getBoundsInScreen).height() < screen.height() / 8

    private fun visit(node: AccessibilityNodeInfo) {
        if (!node.isVisibleToUser) return
        val kind = when {
            node.isEditable -> "輸入框"
            node.isCheckable -> if (node.isChecked) "開關（開）" else "開關（關）"
            node.isClickable -> "按鈕"
            node.isScrollable -> Page.LIST
            else -> null
        }
        val box = Rect().also(node::getBoundsInScreen)
        if (box.intersect(screen) && box.width() > 8 && box.height() > 8) {
            if (kind != null && spots.size < MAX_ITEMS) spots += Spot(node, kind, if (node.isPassword) "（密碼）" else nameOf(node), Rect(box))
            val own = if (node.isPassword) null else node.text ?: node.contentDescription.takeIf { node.childCount == 0 }
            if (!own.isNullOrBlank() && words.size < MAX_WORDS) words += Words(own.toString().trim(), Rect(box))
        }
        for (index in 0 until node.childCount) node.getChild(index)?.let(::visit)
    }

    companion object {
        private const val MAX_ITEMS = 90
        private const val MAX_WORDS = 400

        /** 按鈕自己常常沒有字，字在裡面的小元件 */
        fun nameOf(node: AccessibilityNodeInfo, depth: Int = 0): String {
            val own = listOf(node.text, node.contentDescription, if (node.isEditable) node.hintText else null).firstOrNull { !it.isNullOrBlank() }?.toString()
            if (own != null) return own.replace('\n', ' ').take(80)
            if (depth >= 3) return ""
            return (0 until node.childCount).mapNotNull { node.getChild(it) }.map { nameOf(it, depth + 1) }.filter(String::isNotEmpty).joinToString(" ").take(80)
        }
    }
}
