package app.axondeck.mobile

import android.graphics.Rect
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject

/** 這一步做不到，但前面做過的都算數：停在這裡，把畫面交回去看 */
class Missed(message: String) : Exception(message)

/** 照順序做一串步驟。每一步等畫面停下來才接下一步，並記下有沒有反應。 */
class StepRunner(private val hands: ControlService, private val openApp: (String) -> String) {
    private val said = mutableListOf<String>()
    private val deadline = SystemClock.uptimeMillis() + LIMIT_MS
    /** 收集到的字：在哪裡（清單的哪一項）→ 內容 */
    val found = JSONArray()
    private var room = MAX_FOUND

    fun report() = said.joinToString("\n")

    fun all(steps: JSONArray) {
        for (index in 0 until steps.length()) {
            val words = try { one(steps.getJSONObject(index), "") } catch (stop: Missed) { said += "${index + 1}. 停在這裡：${stop.message}"; return } catch (stop: Refused) { throw Refused("${stop.message}${if (said.isEmpty()) "" else "\n已經做完的：\n${report()}"}") }
            said += "${index + 1}. $words"
        }
    }

    private fun check() {
        hands.check()
        if (SystemClock.uptimeMillis() > deadline) throw Missed("做太久了，先停在這裡")
    }

    /** @param of 正在做清單裡的哪一項 */
    private fun one(row: JSONObject, of: String): String {
        check()
        return when (val op = row.getString("op")) {
            "tap", "long_press" -> press(row, if (op == "tap") 60 else 700)
            "swipe" -> moved("滑動") { hands.swipe(point(row, "x1", "y1"), point(row, "x2", "y2"), row.optLong("ms", 320).coerceIn(80, 3000)) }
            "type" -> {
                val at = if (aims(row)) aim(row).first else null
                moved("輸入") { hands.type(row, at) }
            }
            "key" -> moved("按 ${row.optString("key")}") { hands.key(row.optString("key")) }
            "open" -> open(row.optString("app"))
            "wait" -> wait(row)
            "find" -> find(row)
            "collect" -> collect(row, of)
            "each" -> each(row)
            else -> throw Missed("不認得的動作：$op")
        }
    }

    /** 開 App 要一下子，先等它跑到前面 */
    private fun open(app: String): String {
        val before = hands.page().app
        val words = openApp(app)
        until(2000) { if (hands.page().app != before) true else null }
        quiet()
        return words
    }

    /** 等畫面停下來；剛換頁時會有一瞬間整頁是空的，那不算停 */
    private fun quiet() {
        hands.settle()
        until(2500) { hands.page().let { if (it.spots.isEmpty() && it.words.isEmpty()) null else true } }
    }

    /** 做一下，等畫面停，說有沒有反應 */
    private fun moved(words: String, act: () -> Unit): String {
        val before = hands.page().mark
        act()
        quiet()
        return if (hands.page().mark == before) "$words（畫面沒有變化）" else words
    }

    /* ── 要按哪裡 ── */

    private fun aims(row: JSONObject) = row.has("id") || row.has("target") || row.has("x")

    private fun point(row: JSONObject, x: String, y: String): Pair<Float, Float> {
        if (!row.has(x) || !row.has(y)) throw Missed("${row.optString("op")} 要給 target、id 或座標")
        val screen = hands.page().screen
        return (row.getDouble(x) / 1000 * screen.width()).toFloat() to (row.getDouble(y) / 1000 * screen.height()).toFloat()
    }

    /** 位置與叫什麼名字 */
    private fun aim(row: JSONObject): Pair<Pair<Float, Float>, String> = when {
        row.has("target") -> byText(row).let { (it.box.exactCenterX() to it.box.exactCenterY()) to it.text.take(40) }
        row.has("id") -> byId(row.getInt("id")).let { (it.box.exactCenterX() to it.box.exactCenterY()) to it.name.take(40) }
        else -> point(row, "x", "y") to "指定的位置"
    }

    /** 上一步可能還在換頁，等它出現 */
    private fun byText(row: JSONObject): Words {
        val target = row.getString("target")
        val nth = row.optInt("nth", 1).coerceAtLeast(1)
        return until(row.optLong("ms", 4000).coerceIn(0, MAX_WAIT)) { hands.page().match(target).getOrNull(nth - 1) } ?: throw Missed("畫面上找不到「$target」")
    }

    /** 編號是上次看的時候給的：畫面動過就照名字重找，找不到不要亂按 */
    private fun byId(id: Int): Spot {
        val old = hands.seen.getOrNull(id - 1) ?: throw Missed("沒有編號 $id，先 observe 再操作")
        return until(1500) {
            val alike = hands.page().spots.filter { it.sort == old.sort && if (old.name.isEmpty()) it.box == old.box else it.name == old.name || (it.box == old.box && it.shape == old.shape) }
            alike.minByOrNull { kotlin.math.abs(it.box.centerY() - old.box.centerY()) + kotlin.math.abs(it.box.centerX() - old.box.centerX()) }
        } ?: throw Missed("編號 $id「${old.name}」已經不在畫面上了")
    }

    private fun <T> until(ms: Long, look: () -> T?): T? {
        val end = SystemClock.uptimeMillis() + ms
        while (true) {
            look()?.let { return it }
            check()
            if (SystemClock.uptimeMillis() > end) return null
            Thread.sleep(200)
        }
    }

    private fun press(row: JSONObject, ms: Long): String {
        val (at, name) = aim(row)
        val words = moved("${if (ms > 500) "長按" else "點"}「$name」") { hands.swipe(at, at, ms) }
        val now = hands.page().spots.firstOrNull { it.isSwitch && it.box.contains(at.first.toInt(), at.second.toInt()) } ?: return words
        return "$words，現在是${if (now.node.isChecked) "開" else "關"}"
    }

    private fun wait(row: JSONObject): String {
        val ms = row.optLong("ms", 8000).coerceIn(50, MAX_WAIT)
        if (row.has("target")) { byText(JSONObject().put("target", row.getString("target")).put("ms", ms)); return "等到「${row.getString("target")}」了" }
        if (row.has("gone")) {
            val gone = row.getString("gone")
            return until(ms) { if (hands.page().match(gone).isEmpty()) "「$gone」不見了" else null } ?: throw Missed("等了 ${ms / 1000} 秒，「$gone」還在")
        }
        if (!row.has("ms")) { hands.settle(5000); return "畫面停下來了" }
        until(ms) { null }
        return "等了 $ms 毫秒"
    }

    /* ── 捲動 ── */

    /** 捲一頁，回傳畫面有沒有動；清單自己會捲就請它捲，不會就用滑的 */
    private fun scroll(down: Boolean, first: Boolean): Boolean {
        check()
        val page = hands.page()
        val action = if (down) AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
        val lists = page.lists()
        if (lists.none { it.performAction(action) }) {
            // 已經到底的清單也會說不行；只有第一次、或根本沒有清單時才試著滑
            if (lists.isNotEmpty() && (!first || !down)) return false
            val middle = page.screen.exactCenterX()
            val (from, to) = if (down) 0.72f to 0.32f else 0.32f to 0.72f
            hands.swipe(middle to page.screen.height() * from, middle to page.screen.height() * to, 600)
        }
        quiet()
        return hands.page().mark != page.mark
    }

    private fun find(row: JSONObject): String {
        val target = row.optString("target").ifEmpty { throw Missed("find 要給 target") }
        for (turn in 0..MAX_SCROLLS) {
            if (hands.page().match(target).isNotEmpty()) return "找到「$target」了"
            if (!scroll(!row.optBoolean("up"), turn == 0)) break
        }
        throw Missed("整個捲完都沒有「$target」")
    }

    /** 從現在這裡往下捲，把看到的字接起來；重複的不算 */
    private fun collect(row: JSONObject, of: String): String {
        val most = row.optInt("max", 8).coerceIn(1, MAX_SCROLLS)
        var page = hands.page()
        val lines = page.words.map { it.text }.toMutableList()
        if (lines.isEmpty()) throw Missed("這個畫面讀不到字，要看截圖")
        var pages = 1
        while (pages < most && lines.sumOf { it.length + 1 } < room && scroll(true, pages == 1)) {
            val next = hands.page()
            if (next.app != page.app) break
            val fresh = fresh(page.words, next.words)
            if (fresh.isEmpty()) break
            lines += fresh
            page = next
            pages++
        }
        val text = lines.joinToString("\n").take(room)
        room -= text.length
        found.put(JSONObject().put("of", of).put("text", text))
        return "收集了 $pages 個畫面的字${if (room <= 0) "（太多了，後面的沒有收）" else ""}"
    }

    /** 新畫面裡之前沒看過的：固定不動的標題不算，其他看整頁移了多少，移回去還在舊畫面範圍裡的也不算 */
    private fun fresh(old: List<Words>, new: List<Words>): List<String> {
        val still = old.toSet().intersect(new.toSet())
        val rest = new.filter { it !in still }
        val before = old.filter { it !in still }
        val places = before.groupBy { it.text }
        val shift = rest.flatMap { word -> places[word.text].orEmpty().map { it.box.top - word.box.top } }.filter { it > 0 }.groupingBy { it }.eachCount().maxByOrNull { it.value }?.key
        val edge = before.maxOfOrNull { it.box.bottom }
        return (if (shift == null || edge == null) rest else rest.filter { it.box.top + shift >= edge - 4 }).map { it.text }
    }

    /* ── 清單每一項都做一遍 ── */

    private fun each(row: JSONObject): String {
        val sample = if (row.has("id")) byId(row.getInt("id")) else throw Missed("each 要給 id：清單裡任何一項的編號")
        val steps = row.optJSONArray("do") ?: JSONArray()
        val most = row.optInt("max", 10).coerceIn(1, 30)
        val home = hands.page()
        // 每一項都有的同一顆按鈕（例如「讚」）：按過會變樣子的就不會再按到
        val button = home.spots.count { it.shape == sample.shape && it.name == sample.name } > 1
        val rows = { page: Page -> page.spots.filter { it.shape == sample.shape && it.box.height() > 24 && (!button || (it.name == sample.name && it.kind == sample.kind)) } }
        val done = linkedMapOf<String, String>()
        // 點進去的那一頁可能也有長得一樣的清單：要看到原本那幾項才算回來了
        var known = emptySet<String>()
        var scrolls = 0
        var misses = 0
        while (done.size < most && misses < 3) {
            val keyOf = { spot: Spot -> if (button) contextOf(spot) else spot.name }
            val here = rows(hands.page())
            val next = here.firstOrNull { keyOf(it) !in done }
            if (next == null) { if (scrolls > MAX_SCROLLS || !scroll(true, scrolls++ == 0)) break; continue }
            known = here.map { it.name }.toSet()
            val key = keyOf(next)
            done[key] = try {
                hands.swipe(next.box.exactCenterX() to next.box.exactCenterY(), next.box.exactCenterX() to next.box.exactCenterY(), 60)
                quiet()
                for (index in 0 until steps.length()) steps.getJSONObject(index).let { if (it.optString("op") == "each") throw Missed("each 裡面不能再放 each") else one(it, key.take(60)) }
                misses = 0
                "好了"
            } catch (error: Missed) { misses++; error.message.orEmpty() }
            if (!back(home.app) { page -> page.spots.any { it.shape == sample.shape && (button || it.name in known) } }) return "做了 ${done.size} 項，然後回不到清單了\n${lines(done)}"
        }
        return "做了 ${done.size} 項${if (misses >= 3) "，連續三項都做不到，先停" else ""}\n${lines(done)}"
    }

    private fun lines(done: Map<String, String>) = done.entries.joinToString("\n") { "   - ${it.key.take(60)}：${it.value}" }

    private fun back(app: String, home: (Page) -> Boolean): Boolean {
        val there = { hands.page().let { if (it.app == app && home(it)) true else null } }
        if (there() == true) return true
        repeat(3) {
            check()
            hands.key("back")
            // 清單要一點時間才畫回來，太早再按一次就退過頭了
            if (until(2000, there) == true) return true
        }
        return false
    }

    /** 名字都一樣的按鈕，看它旁邊寫什麼才分得出是哪一項；大到把別項也包進來就停 */
    private fun contextOf(spot: Spot): String {
        var best = spot.name
        var around = spot.node.parent
        repeat(6) {
            val node = around ?: return best
            val words = all(node, 0)
            val tooBig = if (spot.name.isEmpty()) Rect().also(node::getBoundsInScreen).height() > spot.box.height() * 4 else words.split(spot.name).size > 2
            if (tooBig) return best
            if (words.length > best.length) best = words.take(120)
            around = node.parent
        }
        return best
    }

    private fun all(node: AccessibilityNodeInfo, depth: Int): String {
        val own = (node.text ?: node.contentDescription)?.toString()?.replace('\n', ' ').orEmpty()
        if (depth >= 5) return own
        return (listOf(own) + (0 until node.childCount).mapNotNull { node.getChild(it) }.map { all(it, depth + 1) }).filter(String::isNotEmpty).joinToString(" ")
    }

    companion object {
        /** 電腦那邊最多等 210 秒，要早一點停下來才回得了話 */
        private const val LIMIT_MS = 170_000L
        private const val MAX_WAIT = 20_000L
        private const val MAX_SCROLLS = 30
        private const val MAX_FOUND = 20_000
    }
}
