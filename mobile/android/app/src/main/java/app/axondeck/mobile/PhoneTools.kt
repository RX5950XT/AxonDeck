package app.axondeck.mobile

import android.Manifest
import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.health.connect.HealthPermissions
import android.location.LocationManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.CancellationSignal
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.StatFs
import android.provider.AlarmClock
import android.provider.MediaStore
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.util.Base64
import android.view.KeyEvent
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStream
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** 不能做的原因，會原樣說給 Axon 聽 */
class Refused(message: String) : Exception(message)

/** 電腦上的 Axon 請手機做的事。每一類都可以在手機設定關掉（[needs]）。 */
class PhoneTools(private val context: Context) {
    private val vault = App.instance.vault
    private val main = Handler(Looper.getMainLooper())
    private val data = PhoneData(context)
    private val files = PhoneFiles(context)
    private val sense = PhoneSense(context)
    private class Incoming(val uri: Uri, val out: OutputStream)
    private val incoming = ConcurrentHashMap<String, Incoming>()
    private var speech: TextToSpeech? = null

    fun run(tool: String, args: JSONObject): Any {
        // 使用者自己叫出助理的那一刻，要不要給看由系統的助理設定管
        if (tool == "look") return AssistSession.look()
        val group = GROUPS[tool] ?: throw Refused("手機的 AxonDeck 還不會「$tool」，請更新 App")
        if (group !in NAMES) throw Refused(OLD)
        if (!vault.setting("allow.$group", group in OPEN)) throw Refused("使用者在手機上把「${NAMES[group]}」關掉了，要用請他到手機 AxonDeck 的設定打開")
        if (!ready(group)) throw Refused("手機還沒有給 AxonDeck「${NAMES[group]}」的權限，請使用者到手機 AxonDeck 的「這支手機 › Axon 能用這支手機做什麼」打開")
        val query = args.optString("query")
        val limit = args.optInt("limit", 20).coerceIn(1, 100)
        return when (tool) {
            "status" -> status()
            "notifications" -> NoticeService.recent(context)
            "notify" -> { Notices.need(context); Notices.post(context, "axon-say", "axon", args.optString("title").ifEmpty { "Axon" }, args.optString("text")); "已經跳在手機上" }
            "say" -> say(args.optString("text"))
            "ring" -> ring()
            "clipboard_get" -> readClipboard()
            "clipboard_set" -> { clipboard().setPrimaryClip(ClipData.newPlainText("AxonDeck", args.optString("text"))); "已經放進手機的剪貼簿" }
            "list_apps" -> apps(query)
            "open_app" -> openApp(args.optString("app"))
            "open_url" -> openUrl(args.optString("url"))
            "alarm" -> alarm(args)
            "timer" -> launch(Intent(AlarmClock.ACTION_SET_TIMER).putExtra(AlarmClock.EXTRA_LENGTH, args.optInt("seconds", 60)).putExtra(AlarmClock.EXTRA_MESSAGE, args.optString("text")).putExtra(AlarmClock.EXTRA_SKIP_UI, true), "倒數計時")
            "torch" -> torch(args.optBoolean("on", true))
            "volume" -> volume(args.optInt("level", 50))
            "media" -> media(args.optString("key"))
            "location" -> location()
            "notice_reply" -> NoticeService.reply(context, args.optString("id"), args.optString("title"), args.optString("text"))
            "notice_dismiss" -> NoticeService.dismiss(args.optString("id"))
            "files" -> files.find(query, args.optString("kind"), limit)
            "file_read" -> files.read(args.optString("path"), args.optLong("at"))
            "photo" -> photo(args.optBoolean("front"))
            "contacts" -> data.contacts(query, limit)
            "contact_add" -> data.addContact(args.optString("title"), args.optString("to"), args.optString("email"))
            "calendar" -> data.events(args.optString("start"), args.optString("end"), query)
            "calendar_add" -> data.addEvent(args)
            "calendar_delete" -> data.deleteEvent(args.optString("id").toLongOrNull() ?: throw Refused("要給行程的 id"), args.optString("title"))
            "sms" -> data.messages(query, limit)
            "sms_send" -> data.sendMessage(args.optString("to"), args.optString("text"))
            "calls" -> data.calls(query, limit)
            "call" -> data.call(args.optString("to"))
            "usage" -> data.usage(args.optInt("days", 1))
            "steps" -> if (Build.VERSION.SDK_INT >= 34) sense.steps(args.optInt("days", 1)) else throw Refused(OLD)
            "bluetooth" -> sense.bluetooth(args.optBoolean("scan"))
            "brightness" -> brightness(args.optInt("level", 50))
            "ringer" -> ringer(args.optString("mode"))
            "file_begin" -> fileBegin(args.optString("name"))
            "file_part" -> { filePart(args.optString("id"), Base64.decode(args.optString("data"), Base64.DEFAULT)); true }
            "file_end" -> fileEnd(args.optString("id"))
            "observe" -> control().glimpse()
            "act" -> control().act(args.optJSONArray("actions") ?: JSONArray(), ::openApp)
            else -> { ControlService.current?.halt(); "好" }
        }
    }

    /** 連線斷了：傳到一半的檔案不會再有下文 */
    fun dropFiles() { incoming.keys.toList().forEach(::fileDrop) }
    fun close() { dropFiles(); speech?.shutdown(); speech = null }

    private fun control() = ControlService.current ?: throw Refused("手機沒有打開「操作手機」，請使用者到手機 AxonDeck 的設定打開")

    /* ── 狀態 ── */

    fun info(): JSONObject {
        val battery = context.getSystemService(BatteryManager::class.java)
        return JSONObject().put("battery", battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)).put("charging", battery.isCharging).put("network", network())
    }

    private fun network(): String {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val able = manager.getNetworkCapabilities(manager.activeNetwork) ?: return "沒有網路"
        return when {
            able.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
            able.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "行動網路"
            else -> "其他網路"
        }
    }

    private fun status(): JSONObject {
        val disk = StatFs(Environment.getDataDirectory().path)
        val memory = ActivityManager.MemoryInfo().also { context.getSystemService(ActivityManager::class.java).getMemoryInfo(it) }
        val audio = context.getSystemService(AudioManager::class.java)
        val gb = { bytes: Long -> Math.round(bytes / 1e8) / 10.0 }
        return info()
            .put("空間剩下GB", gb(disk.availableBytes)).put("空間全部GB", gb(disk.totalBytes))
            .put("記憶體剩下GB", gb(memory.availMem)).put("記憶體全部GB", gb(memory.totalMem))
            .put("鈴聲", when (audio.ringerMode) { AudioManager.RINGER_MODE_SILENT -> "靜音"; AudioManager.RINGER_MODE_VIBRATE -> "震動"; else -> "響鈴" })
            .put("媒體音量", audio.getStreamVolume(AudioManager.STREAM_MUSIC) * 100 / audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC))
            .put("螢幕鎖著", context.getSystemService(android.app.KeyguardManager::class.java).isKeyguardLocked)
            .put("正在用", ControlService.current?.rootInActiveWindow?.packageName?.toString() ?: "（沒打開「操作手機」看不到）")
            .put("可以用", JSONArray(NAMES.filterKeys { vault.setting("allow.$it", it in OPEN) && ready(it) }.values))
    }

    /** 除了 App 裡的開關，系統的權限也要給 */
    fun ready(group: String) = when (group) {
        "control" -> ControlService.current != null
        "notices" -> NoticeService.on
        "location" -> granted(Manifest.permission.ACCESS_COARSE_LOCATION)
        "media" -> Environment.isExternalStorageManager()
        "usage" -> context.getSystemService(AppOpsManager::class.java).unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, android.os.Process.myUid(), context.packageName) == AppOpsManager.MODE_ALLOWED
        "system" -> Settings.System.canWrite(context) && context.getSystemService(NotificationManager::class.java).isNotificationPolicyAccessGranted
        // 「背景也能讀」是加分的：沒給也能在 App 開著時讀
        "steps" -> granted(HealthPermissions.READ_STEPS)
        else -> ASKS[group].orEmpty().all(::granted)
    }
    fun granted(permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    @Suppress("MissingPermission")
    private fun location(): JSONObject {
        val manager = context.getSystemService(LocationManager::class.java)
        val wait = CountDownLatch(1)
        var found: android.location.Location? = null
        val provider = listOf(LocationManager.FUSED_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER).firstOrNull(manager::isProviderEnabled) ?: throw Refused("手機的定位關著")
        manager.getCurrentLocation(provider, CancellationSignal(), context.mainExecutor) { found = it; wait.countDown() }
        wait.await(20, TimeUnit.SECONDS)
        val spot = found ?: manager.getLastKnownLocation(provider) ?: throw Refused("現在抓不到位置（App 收起來時，要在手機 AxonDeck 的設定按「收起來也能定位」）")
        return JSONObject().put("緯度", spot.latitude).put("經度", spot.longitude).put("誤差公尺", spot.accuracy.toInt())
            .put("幾分鐘前", (System.currentTimeMillis() - spot.time) / 60000).put("地圖", "https://maps.google.com/?q=${spot.latitude},${spot.longitude}")
    }

    /* ── 拍照、亮度、靜音 ── */

    /** 拍照要有畫面：在背景又沒開「操作手機」時，會變成跳通知等使用者點 */
    private fun photo(front: Boolean): JSONObject {
        val answer = CompletableFuture<JSONObject>()
        CameraActivity.waiting = answer
        // 上一張剛拍完，App 的畫面還沒回到前面：等一下，不要當成在背景
        for (turn in 1..15) if (!Ui.visible && ControlService.current == null) Thread.sleep(100)
        val said = launch(Intent(context, CameraActivity::class.java).putExtra("front", front), "Axon 要拍照")
        return try { answer.get(40, TimeUnit.SECONDS) } catch (error: ExecutionException) { throw error.cause ?: error } catch (_: TimeoutException) {
            answer.cancel(false)
            Notices.clear(context, "axon-open")
            throw Refused("還沒拍到。$said")
        }
    }

    private fun brightness(level: Int): String {
        val screen = context.contentResolver
        Settings.System.putInt(screen, Settings.System.SCREEN_BRIGHTNESS_MODE, Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL)
        // 人眼對暗的比較敏感，照平方換算才跟系統的拉桿差不多
        val share = level.coerceIn(0, 100) / 100.0
        Settings.System.putInt(screen, Settings.System.SCREEN_BRIGHTNESS, (share * share * 255).toInt().coerceAtLeast(1))
        return "螢幕亮度調到 $level%（自動亮度關掉了）"
    }

    private fun ringer(mode: String): String {
        val notices = context.getSystemService(NotificationManager::class.java)
        val audio = context.getSystemService(AudioManager::class.java)
        val (sound, words) = mapOf("normal" to (AudioManager.RINGER_MODE_NORMAL to "響鈴"), "vibrate" to (AudioManager.RINGER_MODE_VIBRATE to "震動"), "silent" to (AudioManager.RINGER_MODE_SILENT to "靜音"), "dnd" to (null to "勿擾"))[mode] ?: throw Refused("不認得：$mode")
        notices.setInterruptionFilter(if (sound == null) NotificationManager.INTERRUPTION_FILTER_PRIORITY else NotificationManager.INTERRUPTION_FILTER_ALL)
        if (sound != null) audio.ringerMode = sound
        return "手機改成$words"
    }

    /* ── 聲音 ── */

    private fun ring(): String {
        val player = MediaPlayer().apply {
            setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
            setDataSource(context, RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
            isLooping = true
            prepare()
            start()
        }
        main.postDelayed({ player.release() }, 12_000)
        return "手機會響 12 秒"
    }

    private fun say(text: String): String {
        val wait = CountDownLatch(1)
        var ok = speech != null
        val voice = speech ?: TextToSpeech(context) { ok = it == TextToSpeech.SUCCESS; wait.countDown() }
        if (!ok) wait.await(8, TimeUnit.SECONDS)
        if (ok) voice.language = Locale.TAIWAN
        if (!ok || voice.speak(text.take(TextToSpeech.getMaxSpeechInputLength()), TextToSpeech.QUEUE_ADD, null, "axon") != TextToSpeech.SUCCESS) {
            voice.shutdown()
            speech = null
            throw Refused("手機沒有可以唸的語音")
        }
        speech = voice
        return "正在用手機唸"
    }

    private fun volume(level: Int): String {
        val audio = context.getSystemService(AudioManager::class.java)
        audio.setStreamVolume(AudioManager.STREAM_MUSIC, audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC) * level.coerceIn(0, 100) / 100, 0)
        return "媒體音量調到 $level%"
    }

    private fun media(key: String): String {
        val code = mapOf("play_pause" to KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, "next" to KeyEvent.KEYCODE_MEDIA_NEXT, "previous" to KeyEvent.KEYCODE_MEDIA_PREVIOUS)[key] ?: throw Refused("不認得的播放鍵：$key")
        val audio = context.getSystemService(AudioManager::class.java)
        for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) audio.dispatchMediaKeyEvent(KeyEvent(action, code))
        return "按了"
    }

    private fun torch(on: Boolean): String {
        val cameras = context.getSystemService(CameraManager::class.java)
        val back = cameras.cameraIdList.firstOrNull { cameras.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true } ?: throw Refused("這支手機沒有手電筒")
        cameras.setTorchMode(back, on)
        return if (on) "手電筒開了" else "手電筒關了"
    }

    /* ── 開東西 ── */

    private fun clipboard() = context.getSystemService(ClipboardManager::class.java)
    private fun readClipboard(): String {
        if (!Ui.visible) throw Refused("Android 只讓畫面上的 App 讀剪貼簿，請使用者先打開手機的 AxonDeck")
        val wait = CountDownLatch(1)
        var text = ""
        main.post { text = clipboard().primaryClip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty(); wait.countDown() }
        wait.await(3, TimeUnit.SECONDS)
        return text.take(20000).ifEmpty { "剪貼簿是空的" }
    }

    private fun installed() = context.packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
        .map { it.loadLabel(context.packageManager).toString() to it.activityInfo.packageName }.distinct()

    private fun apps(query: String) = JSONArray(installed().filter { (name, id) -> query.isEmpty() || name.contains(query, true) || id.contains(query, true) }.sortedBy { it.first }.map { (name, id) -> "$name（$id）" })

    private fun openApp(name: String): String {
        val rows = installed()
        val found = rows.firstOrNull { it.second == name || it.first.equals(name, true) } ?: rows.firstOrNull { it.first.contains(name, true) } ?: throw Refused("手機沒有裝「$name」")
        return launch(context.packageManager.getLaunchIntentForPackage(found.second) ?: throw Refused("「${found.first}」打不開"), found.first)
    }

    private fun openUrl(url: String): String {
        val uri = Uri.parse(url)
        if (uri.scheme?.lowercase() !in listOf("http", "https", "tel", "sms", "smsto", "geo", "mailto")) throw Refused("不能開這種網址")
        return launch(Intent(if (uri.scheme == "tel") Intent.ACTION_DIAL else Intent.ACTION_VIEW, uri), url)
    }

    private fun alarm(args: JSONObject): String {
        val (hour, minute) = Regex("^(\\d{1,2}):(\\d{2})$").find(args.optString("time"))?.destructured?.let { (h, m) -> h.toInt() to m.toInt() } ?: throw Refused("時間要寫成 HH:MM")
        return launch(Intent(AlarmClock.ACTION_SET_ALARM).putExtra(AlarmClock.EXTRA_HOUR, hour).putExtra(AlarmClock.EXTRA_MINUTES, minute)
            .putExtra(AlarmClock.EXTRA_MESSAGE, args.optString("text")).putExtra(AlarmClock.EXTRA_SKIP_UI, true), "鬧鐘 ${args.optString("time")}")
    }

    /** Android 不讓背景的 App 直接開畫面；開不了就跳一則通知讓使用者點 */
    private fun launch(intent: Intent, what: String): String {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (intent.resolveActivity(context.packageManager) == null && intent.`package` == null && intent.component == null) throw Refused("手機沒有可以開「$what」的 App")
        val control = ControlService.current
        if (!Ui.visible && control == null && !AssistSession.open) {
            Notices.need(context)
            Notices.post(context, "axon-open", "axon", "點一下打開", what, null, intent)
            return "App 在背景，已經在手機跳通知「點一下打開：$what」，要使用者點"
        }
        (control ?: context).startActivity(intent)
        return "已經打開「$what」"
    }

    /* ── 收檔案，放到「下載」 ── */

    fun fileBegin(name: String): String {
        val values = ContentValues().apply { put(MediaStore.Downloads.DISPLAY_NAME, name.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").takeLast(120).ifBlank { "檔案" }); put(MediaStore.Downloads.IS_PENDING, 1) }
        val uri = context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw Refused("手機存不進檔案")
        val id = UUID.randomUUID().toString()
        incoming[id] = Incoming(uri, context.contentResolver.openOutputStream(uri) ?: throw Refused("手機存不進檔案"))
        return id
    }

    fun filePart(id: String, bytes: ByteArray) {
        val row = incoming[id] ?: throw Refused("這個檔案沒有傳完整")
        try { row.out.write(bytes) } catch (error: java.io.IOException) {
            fileDrop(id)
            throw Refused("手機存不下這個檔案，可能是空間滿了")
        }
    }

    fun fileDrop(id: String) {
        val row = incoming.remove(id) ?: return
        runCatching { row.out.close() }
        runCatching { context.contentResolver.delete(row.uri, null, null) }
    }

    fun fileEnd(id: String): String {
        val row = incoming.remove(id) ?: throw Refused("這個檔案沒有傳完整")
        row.out.close()
        context.contentResolver.update(row.uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
        val name = context.contentResolver.query(row.uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null } ?: "檔案"
        Notices.post(context, "axon-file", "axon", "收到檔案", name, null,
            Intent(Intent.ACTION_VIEW).setDataAndType(row.uri, context.contentResolver.getType(row.uri)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
        return name
    }

    companion object {
        /** 工具 → 手機設定裡的哪一個開關 */
        private val GROUPS = mapOf(
            "status" to "basic", "notify" to "basic", "say" to "basic", "ring" to "basic", "volume" to "basic", "torch" to "basic", "media" to "basic", "alarm" to "basic", "timer" to "basic", "stop" to "basic",
            "clipboard_get" to "clipboard", "clipboard_set" to "clipboard", "list_apps" to "apps", "open_app" to "apps", "open_url" to "apps",
            "file_begin" to "files", "file_part" to "files", "file_end" to "files",
            "notifications" to "notices", "notice_reply" to "notices", "notice_dismiss" to "notices", "location" to "location",
            "files" to "media", "file_read" to "media", "photo" to "camera", "contacts" to "contacts", "contact_add" to "contacts",
            "calendar" to "calendar", "calendar_add" to "calendar", "calendar_delete" to "calendar", "sms" to "sms", "sms_send" to "sms", "calls" to "calls", "call" to "calls",
            "usage" to "usage", "steps" to "steps", "bluetooth" to "bluetooth", "brightness" to "system", "ringer" to "system", "observe" to "control", "act" to "control"
        )
        private const val OLD = "手機要 Android 14 以上才看得到步數"
        val NAMES = linkedMapOf("basic" to "狀態、提醒與手電筒", "clipboard" to "剪貼簿", "apps" to "開 App 與網址", "files" to "接收檔案",
            "media" to "照片與檔案", "camera" to "拍照", "contacts" to "聯絡人", "calendar" to "行事曆", "sms" to "簡訊", "calls" to "電話", "notices" to "通知", "location" to "位置", "usage" to "使用時間", "steps" to "步數", "bluetooth" to "藍牙裝置", "system" to "亮度與靜音", "control" to "操作手機")
            .apply { if (Build.VERSION.SDK_INT < 34) remove("steps") }
        /** 打開時系統會跳出來問的那幾種；其他的要到系統設定頁打開 */
        val ASKS = mapOf(
            "location" to listOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION),
            "camera" to listOf(Manifest.permission.CAMERA),
            "contacts" to listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS),
            "calendar" to listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
            "sms" to listOf(Manifest.permission.READ_SMS, Manifest.permission.SEND_SMS),
            "calls" to listOf(Manifest.permission.READ_CALL_LOG, Manifest.permission.CALL_PHONE),
            "steps" to listOf(HealthPermissions.READ_STEPS, HealthPermissions.READ_HEALTH_DATA_IN_BACKGROUND),
            "bluetooth" to listOf(Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_SCAN)
        )
        /** 一開始就開著的；看得到個人資料、會動到手機的都要使用者自己打開 */
        val OPEN = setOf("basic", "clipboard", "apps", "files")
    }
}
