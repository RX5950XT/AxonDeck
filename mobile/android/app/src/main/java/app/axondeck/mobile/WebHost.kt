package app.axondeck.mobile

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.view.View
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream

/** 裝介面的網頁框：App 本體與助理面板都用這一種 */
object WebHost {
    const val HOST = "appassets.androidplatform.net"
    const val ORIGIN = "https://$HOST"

    @SuppressLint("SetJavaScriptEnabled")
    fun view(context: Context): WebView {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        return WebView(context).apply {
            setBackgroundColor(Color.TRANSPARENT)
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                textZoom = 100
                // Axon 的聲音是電腦送來才播的，不是手指按下去的那一刻
                mediaPlaybackRequiresUserGesture = false
                setSupportZoom(false)
            }
        }
    }

    fun assets(context: Context): WebViewAssetLoader = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context)).build()

    fun refuse(code: Int = 403, why: String = "Blocked") = WebResourceResponse("text/plain", "utf-8", code, why, emptyMap(), ByteArrayInputStream(ByteArray(0)))

    /** Axon 畫的圖放在這個框：可以跑程式但完全沒有網路（跟電腦版 `axon/visual.js` 同一套規矩） */
    fun visual(context: Context) = WebResourceResponse("text/html", "utf-8", 200, "OK", mapOf("Content-Security-Policy" to VISUAL_POLICY, "Cache-Control" to "no-store"),
        context.assets.open("www/visual.html"))

    private const val VISUAL_POLICY = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'"
}
