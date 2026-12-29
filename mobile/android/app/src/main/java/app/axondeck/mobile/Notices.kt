package app.axondeck.mobile

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject

/** 電腦那邊做完了、在等你：跳手機通知，點了直接到那個對話 */
object Notices {
    fun show(context: Context, row: JSONObject) {
        val kind = row.optString("kind")
        val spot = row.optString("terminal").ifEmpty { row.optString("thread") }
        val vault = App.instance.vault
        if (!vault.setting(if (kind == "axon" || kind == "reminder") "noticeAxon" else "noticeWork", true)) return
        if (Ui.visible && Ui.watching == spot && kind != "reminder") return
        val (title, body) = when (kind) {
            "waiting" -> "等你回答" to row.optString("title")
            "done" -> "做完了" to row.optString("title")
            else -> row.optString("title", "Axon") to row.optString("body")
        }
        post(context, spot.ifEmpty { kind }, if (kind == "waiting" || kind == "done") "work" else "axon", title, body, JSONObject().put("kind", kind).put("spot", spot))
    }

    fun post(context: Context, tag: String, channel: String, title: String, body: String, target: JSONObject? = null, action: Intent? = null) {
        val intent = action ?: Intent(context, MainActivity::class.java).putExtra("target", target?.toString())
        val note = Notification.Builder(context, channel).setSmallIcon(R.drawable.ic_notice).setContentTitle(title).setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body)).setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(context, tag.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)).build()
        context.getSystemService(NotificationManager::class.java).notify(tag, 2, note)
    }

    /** 系統沒給通知權限時跳了也看不到，不能說「已經跳了」 */
    fun need(context: Context) {
        if (!context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()) throw Refused("手機沒有允許 AxonDeck 跳通知，請使用者到手機 AxonDeck 的設定打開")
    }

    fun clear(context: Context, tag: String) = context.getSystemService(NotificationManager::class.java).cancel(tag, 2)
    fun clearAll(context: Context) = context.getSystemService(NotificationManager::class.java).run { activeNotifications.filter { it.id == 2 }.forEach { cancel(it.tag, 2) } }
}

/** 讀這支手機的通知；使用者要在系統設定打開才會有 */
class NoticeService : NotificationListenerService() {
    override fun onListenerConnected() { current = this; Ui.abilities?.invoke() }
    override fun onListenerDisconnected() { current = null; Ui.abilities?.invoke() }

    companion object {
        @Volatile private var current: NoticeService? = null
        val on get() = current != null

        fun recent(context: Context): JSONArray {
            val rows = current?.activeNotifications ?: throw Refused("手機沒有打開「讀通知」，請使用者到手機 AxonDeck 的設定打開")
            val packages = context.packageManager
            return JSONArray(rows.filter { it.packageName != context.packageName && !it.isOngoing }.sortedByDescending(StatusBarNotification::getPostTime).take(40).map { row ->
                val extras = row.notification.extras
                JSONObject()
                    .put("app", runCatching { packages.getApplicationLabel(packages.getApplicationInfo(row.packageName, 0)).toString() }.getOrDefault(row.packageName))
                    .put("title", extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty())
                    .put("text", (extras.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: extras.getCharSequence(Notification.EXTRA_TEXT))?.toString().orEmpty().take(600))
                    .put("time", java.text.SimpleDateFormat("MM/dd HH:mm", java.util.Locale.TAIWAN).format(row.postTime))
            })
        }
    }
}
