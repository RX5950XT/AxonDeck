package app.axondeck.mobile

import android.app.Activity
import android.app.KeyguardManager
import android.os.Bundle

/** 鎖著時聽到「Hey Axon」：亮螢幕請使用者解鎖，解開才叫出助理。別人喊的話就停在鎖定畫面 */
class UnlockActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        AssistService.showOnceUnlocked()
        getSystemService(KeyguardManager::class.java).requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            // 螢幕剛亮時會太早回報，所以解開了沒有是聽系統的「解鎖了」
            override fun onDismissSucceeded() = finish()
            override fun onDismissCancelled() = finish()
            override fun onDismissError() = finish()
        })
    }
}
