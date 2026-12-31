package app.axondeck.mobile

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.SystemClock
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import kotlin.concurrent.thread

/**
 * App 自己更新：看 GitHub 最新的發行版，使用者按了才下載，直接寫進系統的安裝程式。
 * 簽章跟現在這個不一樣、版本比較舊的，系統會擋。
 */
object Updater {
    private const val LATEST = "https://api.github.com/repos/RX5950XT/AxonDeck/releases/latest"
    private const val FILES = "https://github.com/RX5950XT/AxonDeck/releases/download/"
    private const val AGAIN_MS = 6 * 60 * 60 * 1000L
    private const val MAX_SIZE = 300L * 1024 * 1024
    /** 之後是「該下載哪個檔案」，手機用不到 */
    private const val NOTES_END = "<!-- axondeck-downloads"

    private class Found(val version: String, val notes: String, val url: String, val size: Long, val sha256: String)
    @Volatile private var found: Found? = null
    @Volatile private var checkedAt = 0L
    /** idle｜checking｜loading｜installing */
    @Volatile private var doing = "idle"
    @Volatile private var percent = 0

    /** 把現在的情況告訴畫面；`said`＝這次要跳出來的一句話 */
    fun tell(said: String = "", bad: Boolean = false) = Ui.event("native:update", JSONObject().put("doing", doing).put("percent", percent).put("said", said).put("bad", bad)
        .put("version", found?.version.orEmpty()).put("notes", found?.notes.orEmpty()).put("size", found?.size ?: 0))

    @Synchronized private fun begin(next: String): Boolean {
        if (doing != "idle") return false
        doing = next
        percent = 0
        return true
    }
    private fun end(said: String = "", bad: Boolean = false) { doing = "idle"; tell(said, bad) }

    /** @param asked 使用者自己按的：沒有新版、查不到也要說一聲 */
    fun check(asked: Boolean) {
        if (!asked && checkedAt > 0 && SystemClock.elapsedRealtime() - checkedAt < AGAIN_MS) return
        if (!begin("checking")) return
        tell()
        thread {
            try {
                found = newest()
                checkedAt = SystemClock.elapsedRealtime()
                end(if (asked && found == null) "已經是最新版" else "")
            } catch (error: Exception) {
                android.util.Log.w("AxonDeck", "查不到新版", error)
                end(if (asked) "查不到新版，等一下再試。" else "", asked)
            }
        }
    }

    private fun newest(): Found? {
        val release = JSONObject(open(LATEST).run { try { inputStream.bufferedReader().readText() } finally { disconnect() } })
        val version = release.getString("tag_name").removePrefix("v")
        if (!newer(version, BuildConfig.VERSION_NAME)) return null
        val assets = release.getJSONArray("assets")
        // 剛發行時 APK 可能還沒傳上去：當作還沒有新版
        val file = (0 until assets.length()).map(assets::getJSONObject).firstOrNull { it.getString("name") == "AxonDeck-$version-android.apk" } ?: return null
        val sha256 = file.optString("digest").removePrefix("sha256:")
        val url = file.getString("browser_download_url")
        val size = file.getLong("size")
        if (!Regex("[0-9a-f]{64}").matches(sha256) || !url.startsWith(FILES) || size !in 1..MAX_SIZE) throw IOException("發行版的檔案資料不對")
        return Found(version, release.optString("body").substringBefore(NOTES_END).trim(), url, size, sha256)
    }

    private fun newer(next: String, now: String): Boolean {
        val (a, b) = listOf(next, now).map { row -> row.split(".").map { it.toIntOrNull() ?: return false } }
        return a.zip(b).firstOrNull { (x, y) -> x != y }?.let { (x, y) -> x > y } ?: false
    }

    private fun open(url: String) = (URI(url).toURL().openConnection() as HttpURLConnection).apply {
        connectTimeout = 15_000
        readTimeout = 30_000
        setRequestProperty("User-Agent", "AxonDeck")
        if (responseCode != 200) { disconnect(); throw IOException("HTTP $responseCode") }
    }

    fun install(context: Context) {
        val next = found ?: return
        if (!begin("loading")) return
        tell()
        thread {
            val installer = context.packageManager.packageInstaller
            var id = -1
            try {
                // 上次下載到一半被關掉的，先丟掉
                installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
                id = installer.createSession(PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(context.packageName)
                    setSize(next.size)
                    setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                })
                installer.openSession(id).use { session ->
                    download(next, session)
                    doing = "installing"
                    tell()
                    val answer = Intent(context, UpdateReceiver::class.java).putExtra("version", next.version)
                    session.commit(PendingIntent.getBroadcast(context, id, answer, PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT).intentSender)
                }
            } catch (error: Exception) {
                android.util.Log.w("AxonDeck", "更新沒有下載成功", error)
                if (id >= 0) runCatching { installer.abandonSession(id) }
                end((error as? Refused)?.message ?: "沒有下載成功，再試一次。", true)
            }
        }
    }

    private fun download(next: Found, session: PackageInstaller.Session) {
        val digest = MessageDigest.getInstance("SHA-256")
        val from = open(next.url)
        try {
            session.openWrite("base.apk", 0, next.size).use { out ->
                from.inputStream.use { input ->
                    val part = ByteArray(1 shl 16)
                    var done = 0L
                    while (true) {
                        val got = input.read(part)
                        if (got < 0) break
                        done += got
                        if (done > next.size) throw Refused("下載到的檔案不對，沒有安裝。")
                        out.write(part, 0, got)
                        digest.update(part, 0, got)
                        val now = (done * 100 / next.size).toInt()
                        if (now != percent) { percent = now; tell() }
                    }
                }
                session.fsync(out)
            }
        } finally { from.disconnect() }
        if (digest.digest().joinToString("") { "%02x".format(it) } != next.sha256) throw Refused("下載到的檔案不對，沒有安裝。")
    }

    /** 系統安裝程式的回覆；裝成功的話 App 會直接被換掉，等不到回覆 */
    fun answered(status: Int, reason: String?) {
        if (status == PackageInstaller.STATUS_SUCCESS) return end()
        android.util.Log.w("AxonDeck", "更新沒有裝成：$status $reason")
        when (status) {
            PackageInstaller.STATUS_FAILURE_ABORTED -> end()
            PackageInstaller.STATUS_FAILURE_STORAGE -> end("手機空間不夠，清出一些再更新。", true)
            PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> end("這個檔案跟現在裝的 AxonDeck 簽章不同，系統不給裝。", true)
            PackageInstaller.STATUS_FAILURE_BLOCKED -> end("手機的安全設定擋住了安裝。", true)
            else -> end("系統沒有裝成，再試一次。", true)
        }
    }
}

class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status != PackageInstaller.STATUS_PENDING_USER_ACTION) return Updater.answered(status, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE))
        val ask = intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) ?: return
        // 人不在畫面上時系統不給跳視窗，改用通知
        if (Ui.visible) context.startActivity(ask)
        else Notices.post(context, "update", "axon", "可以更新了", "點一下安裝 AxonDeck ${intent.getStringExtra("version")}", null, ask)
    }
}
