package app.axondeck.mobile

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class App : Application() {
    val vault by lazy { Vault(this) }

    override fun onCreate() {
        super.onCreate()
        instance = this
        getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(
            channel("link", "與電腦保持連線", NotificationManager.IMPORTANCE_MIN),
            channel("work", "做完了、等你回答", NotificationManager.IMPORTANCE_HIGH),
            channel("axon", "Axon 的訊息與提醒", NotificationManager.IMPORTANCE_HIGH)
        ))
    }

    private fun channel(id: String, name: String, level: Int) = NotificationChannel(id, name, level).apply { if (id == "link") setShowBadge(false) }

    companion object {
        lateinit var instance: App; private set
    }
}

/** 開機、App 更新後自己接回電腦 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        // 更新會把畫面關掉，留一則通知點回來
        if (intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) Notices.post(context, "update", "axon", "AxonDeck 更新好了", "現在是 ${BuildConfig.VERSION_NAME}，點一下打開")
        if (App.instance.vault.computer() != null && App.instance.vault.setting("keepLink", true)) LinkService.start(context)
    }
}
