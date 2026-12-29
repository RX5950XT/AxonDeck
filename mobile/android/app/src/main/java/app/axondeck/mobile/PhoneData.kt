package app.axondeck.mobile

import android.app.PendingIntent
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.BroadcastReceiver
import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CallLog
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.Email
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.ContactsContract.CommonDataKinds.StructuredName
import android.provider.Telephony
import android.telecom.TelecomManager
import android.telephony.SmsManager
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** 手機裡的個人資料：聯絡人、行事曆、簡訊、通話、使用時間。權限在 [PhoneTools] 先擋過才會進來。 */
class PhoneData(private val context: Context) {
    private val zone get() = ZoneId.systemDefault()

    /* ── 聯絡人 ── */

    fun contacts(query: String, limit: Int): JSONArray {
        val people = linkedMapOf<Long, JSONObject>()
        val found = if (query.isBlank()) null else matching(query)
        if (found != null && found.isEmpty()) return JSONArray()
        val where = "${ContactsContract.Data.MIMETYPE} IN (?,?)" + (found?.let { " AND ${ContactsContract.Data.CONTACT_ID} IN (${it.joinToString(",")})" } ?: "")
        rows(ContactsContract.Data.CONTENT_URI, arrayOf(ContactsContract.Data.CONTACT_ID, ContactsContract.Data.DISPLAY_NAME, ContactsContract.Data.MIMETYPE, ContactsContract.Data.DATA1),
            where, arrayOf(Phone.CONTENT_ITEM_TYPE, Email.CONTENT_ITEM_TYPE), "${ContactsContract.Data.DISPLAY_NAME} COLLATE LOCALIZED") { row ->
            val id = row.getLong(0)
            if (id !in people && people.size >= limit) return@rows
            val person = people.getOrPut(id) { JSONObject().put("name", row.getString(1).orEmpty()).put("phones", JSONArray()).put("emails", JSONArray()) }
            person.getJSONArray(if (row.getString(2) == Phone.CONTENT_ITEM_TYPE) "phones" else "emails").put(row.getString(3).orEmpty())
        }
        return JSONArray(people.values)
    }

    /** 系統的搜尋會比電話寫法（橫線、國碼）和信箱，但名字只從頭比，「小明」找不到「王小明」，所以名字再比一次 */
    private fun matching(query: String): Set<Long> = buildSet {
        rows(Uri.withAppendedPath(ContactsContract.Contacts.CONTENT_FILTER_URI, Uri.encode(query.trim())), arrayOf(ContactsContract.Contacts._ID)) { add(it.getLong(0)) }
        rows(ContactsContract.Contacts.CONTENT_URI, arrayOf(ContactsContract.Contacts._ID, ContactsContract.Contacts.DISPLAY_NAME)) { if (it.getString(1)?.contains(query.trim(), true) == true) add(it.getLong(0)) }
    }

    fun addContact(name: String, phone: String, email: String): String {
        if (name.isBlank() || (phone.isBlank() && email.isBlank())) throw Refused("要有名字，還要有電話或信箱")
        val put = { type: String, field: String, value: String ->
            ContentProviderOperation.newInsert(ContactsContract.Data.CONTENT_URI).withValueBackReference(ContactsContract.Data.RAW_CONTACT_ID, 0)
                .withValue(ContactsContract.Data.MIMETYPE, type).withValue(field, value.trim()).build()
        }
        context.contentResolver.applyBatch(ContactsContract.AUTHORITY, arrayListOf(
            // 不指定帳號：系統會放進使用者選的預設位置
            ContentProviderOperation.newInsert(ContactsContract.RawContacts.CONTENT_URI).withValues(ContentValues()).withValue(ContactsContract.RawContacts.ACCOUNT_NAME, null).withValue(ContactsContract.RawContacts.ACCOUNT_TYPE, null).build(),
            put(StructuredName.CONTENT_ITEM_TYPE, StructuredName.DISPLAY_NAME, name)
        ).apply {
            if (phone.isNotBlank()) add(put(Phone.CONTENT_ITEM_TYPE, Phone.NUMBER, phone))
            if (email.isNotBlank()) add(put(Email.CONTENT_ITEM_TYPE, Email.ADDRESS, email))
        })
        return "已經加進聯絡人：$name"
    }

    private fun nameOf(number: String): String? = runCatching {
        var name: String? = null
        rows(Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number)), arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME)) { name = name ?: it.getString(0) }
        name
    }.getOrNull() // 沒給聯絡人權限時就只顯示號碼

    /* ── 行事曆 ── */

    fun events(from: String, to: String, query: String): JSONArray {
        val start = if (from.isBlank()) LocalDate.now().atStartOfDay() else moment(from).first
        val end = if (to.isBlank()) start.plusDays(7) else moment(to).let { (time, wholeDay) -> if (wholeDay) time.plusDays(1) else time }
        if (!end.isAfter(start) || end.isAfter(start.plusDays(400))) throw Refused("時間範圍不對：結束要在開始後面，最多一年")
        val (first, last) = millis(start) to millis(end)
        val uri = CalendarContract.Instances.CONTENT_URI.buildUpon().also { ContentUris.appendId(it, first); ContentUris.appendId(it, last) }.build()
        val out = JSONArray()
        rows(uri, arrayOf(CalendarContract.Instances.EVENT_ID, CalendarContract.Instances.TITLE, CalendarContract.Instances.BEGIN, CalendarContract.Instances.END, CalendarContract.Instances.ALL_DAY,
            CalendarContract.Instances.EVENT_LOCATION, CalendarContract.Instances.DESCRIPTION, CalendarContract.Instances.CALENDAR_DISPLAY_NAME, CalendarContract.Instances.RRULE),
            "${CalendarContract.Instances.VISIBLE} = 1", null, CalendarContract.Instances.BEGIN) { row ->
            val texts = listOf(1, 5, 6).map { row.getString(it).orEmpty() }
            if (out.length() >= MAX_ROWS || (query.isNotBlank() && texts.none { it.contains(query, true) })) return@rows
            val wholeDay = row.getInt(4) == 1
            // 整天的行程存的是 UTC 的零點；範圍邊上會多抓到前一天的
            if (wholeDay && row.getLong(3) <= millis(start, ZoneOffset.UTC)) return@rows
            out.put(JSONObject().put("id", row.getLong(0)).put("title", texts[0]).put("start", say(row.getLong(2), wholeDay)).put("end", say(row.getLong(3) - if (wholeDay) 1 else 0, wholeDay))
                .put("place", texts[1]).put("note", texts[2].take(500)).put("calendar", row.getString(7).orEmpty()).put("repeats", !row.getString(8).isNullOrEmpty()))
        }
        return out
    }

    fun addEvent(args: JSONObject): String {
        val title = args.optString("title").ifBlank { throw Refused("行程要有標題") }
        val (start, wholeDay) = moment(args.optString("start"))
        val end = args.optString("end").ifBlank { null }?.let { moment(it).first.plusDays(if (wholeDay) 1 else 0) } ?: if (wholeDay) start.plusDays(1) else start.plusHours(1)
        if (!end.isAfter(start)) throw Refused("結束時間要在開始後面")
        val place = if (wholeDay) ZoneOffset.UTC else zone
        val event = context.contentResolver.insert(CalendarContract.Events.CONTENT_URI, ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, calendar())
            put(CalendarContract.Events.TITLE, title)
            put(CalendarContract.Events.DTSTART, millis(start, place))
            put(CalendarContract.Events.DTEND, millis(end, place))
            put(CalendarContract.Events.ALL_DAY, if (wholeDay) 1 else 0)
            put(CalendarContract.Events.EVENT_TIMEZONE, if (wholeDay) "UTC" else zone.id)
            put(CalendarContract.Events.EVENT_LOCATION, args.optString("place"))
            put(CalendarContract.Events.DESCRIPTION, args.optString("text"))
        }) ?: throw Refused("行事曆存不進去")
        if (args.has("minutes")) context.contentResolver.insert(CalendarContract.Reminders.CONTENT_URI, ContentValues().apply {
            put(CalendarContract.Reminders.EVENT_ID, ContentUris.parseId(event))
            put(CalendarContract.Reminders.MINUTES, args.getInt("minutes").coerceIn(0, 40320))
            put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT)
        })
        return "已經加進行事曆：$title，${say(millis(start, place), wholeDay)}（id ${ContentUris.parseId(event)}）"
    }

    /** 主要的那本；沒標主要的就用第一本可以寫的 */
    private fun calendar(): Long {
        var found: Long? = null
        rows(CalendarContract.Calendars.CONTENT_URI, arrayOf(CalendarContract.Calendars._ID), "${CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL} >= ${CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR}", null,
            "${CalendarContract.Calendars.IS_PRIMARY} DESC, ${CalendarContract.Calendars.VISIBLE} DESC, ${CalendarContract.Calendars._ID}") { found = found ?: it.getLong(0) }
        return found ?: throw Refused("手機裡沒有可以寫的行事曆，請使用者先在行事曆 App 登入帳號")
    }

    /** 使用者同意的是這個標題，跟要刪的不是同一個就不刪 */
    fun deleteEvent(id: Long, agreed: String): String {
        val uri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id)
        var title: String? = null
        rows(uri, arrayOf(CalendarContract.Events.TITLE)) { title = it.getString(0).orEmpty() }
        if (title != null && title != agreed) throw Refused("title 要跟行程的標題一樣：$title")
        if (title == null || context.contentResolver.delete(uri, null, null) == 0) throw Refused("找不到這個行程，先用 calendar 看一次")
        return "刪掉了：$title"
    }

    /** `YYYY-MM-DD` 或 `YYYY-MM-DD HH:MM` @return 時間、是不是整天 */
    private fun moment(text: String): Pair<LocalDateTime, Boolean> = try {
        val clean = text.trim().replace('T', ' ')
        if (clean.length <= 10) LocalDate.parse(clean).atStartOfDay() to true else LocalDateTime.of(LocalDate.parse(clean.take(10)), LocalTime.parse(clean.drop(11))) to false
    } catch (_: DateTimeParseException) { throw Refused("時間要寫成 YYYY-MM-DD HH:MM") }

    private fun millis(time: LocalDateTime, place: ZoneId = zone) = time.atZone(place).toInstant().toEpochMilli()
    private fun say(at: Long, wholeDay: Boolean = false) = DateTimeFormatter.ofPattern(if (wholeDay) "yyyy-MM-dd" else "yyyy-MM-dd HH:mm").format(Instant.ofEpochMilli(at).atZone(if (wholeDay) ZoneOffset.UTC else zone))

    /* ── 簡訊與電話 ── */

    fun messages(query: String, limit: Int): JSONArray {
        val out = JSONArray()
        val names = HashMap<String, String?>()
        rows(Telephony.Sms.CONTENT_URI, arrayOf(Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE, Telephony.Sms.TYPE), null, null, "${Telephony.Sms.DATE} DESC") { row ->
            if (out.length() >= limit) return@rows
            val number = row.getString(0).orEmpty()
            val body = row.getString(1).orEmpty()
            val name = names.getOrPut(number) { nameOf(number) }.orEmpty()
            if (query.isNotBlank() && listOf(number, body, name).none { it.contains(query, true) }) return@rows
            out.put(JSONObject().put("number", number).put("name", name).put("text", body.take(1000)).put("time", say(row.getLong(2))).put("sent", row.getInt(3) != Telephony.Sms.MESSAGE_TYPE_INBOX))
        }
        return out
    }

    fun sendMessage(to: String, text: String): String {
        val number = phoneNumber(to)
        if (text.isBlank()) throw Refused("簡訊沒有內容")
        val manager = context.getSystemService(SmsManager::class.java)
        val parts = manager.divideMessage(text)
        val action = "app.axondeck.mobile.SENT.${UUID.randomUUID()}"
        val wait = CountDownLatch(parts.size)
        var failed = 0
        val listener = object : BroadcastReceiver() { override fun onReceive(context: Context, intent: Intent) { if (resultCode != android.app.Activity.RESULT_OK) failed = resultCode; wait.countDown() } }
        context.registerReceiver(listener, IntentFilter(action), Context.RECEIVER_NOT_EXPORTED)
        try {
            val sent = PendingIntent.getBroadcast(context, 0, Intent(action).setPackage(context.packageName), PendingIntent.FLAG_IMMUTABLE)
            manager.sendMultipartTextMessage(number, null, parts, ArrayList(parts.map { sent }), null)
            if (!wait.await(30, TimeUnit.SECONDS)) return "交給手機送了，但還沒收到「送出」的回報，請使用者看一下訊息 App"
        } finally { context.unregisterReceiver(listener) }
        if (failed != 0) throw Refused("簡訊沒有送出去（代碼 $failed），可能沒有訊號或 SIM 卡")
        return "簡訊送出了：${nameOf(number) ?: number}"
    }

    fun calls(query: String, limit: Int): JSONArray {
        val out = JSONArray()
        rows(CallLog.Calls.CONTENT_URI, arrayOf(CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME, CallLog.Calls.DATE, CallLog.Calls.DURATION, CallLog.Calls.TYPE), null, null, "${CallLog.Calls.DATE} DESC") { row ->
            val (number, name) = row.getString(0).orEmpty() to row.getString(1).orEmpty()
            if (out.length() >= limit || (query.isNotBlank() && listOf(number, name).none { it.contains(query, true) })) return@rows
            out.put(JSONObject().put("number", number).put("name", name).put("time", say(row.getLong(2))).put("seconds", row.getLong(3)).put("kind", when (row.getInt(4)) {
                CallLog.Calls.INCOMING_TYPE -> "接到"; CallLog.Calls.OUTGOING_TYPE -> "打出"; CallLog.Calls.MISSED_TYPE -> "未接"; CallLog.Calls.REJECTED_TYPE -> "拒接"; else -> "其他"
            }))
        }
        return out
    }

    @Suppress("MissingPermission")
    fun call(to: String): String {
        val number = phoneNumber(to)
        context.getSystemService(TelecomManager::class.java).placeCall(Uri.fromParts("tel", number, null), Bundle())
        return "正在用手機打給 ${nameOf(number) ?: number}"
    }

    private fun phoneNumber(text: String) = text.trim().takeIf { Regex("^[+*#]?[0-9][0-9 ()*#-]{1,24}$").matches(it) } ?: throw Refused("這不是電話號碼：$text（先用 contacts 查號碼）")

    /* ── 使用時間 ── */

    /** 自己把「打開」到「離開」加起來：系統現成的統計切在它自己的日界線，會跟「今天」對不上 */
    fun usage(days: Int): JSONObject {
        val end = System.currentTimeMillis()
        val start = millis(LocalDate.now().minusDays(days.coerceIn(1, 7) - 1L).atStartOfDay())
        val events = context.getSystemService(UsageStatsManager::class.java).queryEvents(start, end)
        val total = HashMap<String, Long>()
        var now: Pair<String, Long>? = null
        val close = { at: Long -> now?.let { (app, since) -> total.merge(app, at - since, Long::plus) }; now = null }
        val event = UsageEvents.Event()
        while (events.getNextEvent(event)) when (event.eventType) {
            UsageEvents.Event.ACTIVITY_RESUMED -> if (now?.first != event.packageName) { close(event.timeStamp); now = event.packageName to event.timeStamp }
            UsageEvents.Event.ACTIVITY_PAUSED -> if (now?.first == event.packageName) close(event.timeStamp)
            UsageEvents.Event.SCREEN_NON_INTERACTIVE, UsageEvents.Event.DEVICE_SHUTDOWN -> close(event.timeStamp)
        }
        close(end)
        val packages = context.packageManager
        // 查不到名字的是桌面這類系統畫面，不算在用 App
        val rows = total.filter { it.value >= 60_000 }.mapNotNull { (id, time) -> runCatching { packages.getApplicationLabel(packages.getApplicationInfo(id, 0)).toString() to time }.getOrNull() }.sortedByDescending { it.second }
        return JSONObject().put("從", say(start)).put("合計分鐘", rows.sumOf { it.second } / 60_000).put("App", JSONArray(rows.take(20).map { (name, time) -> JSONObject().put("name", name).put("minutes", time / 60_000) }))
    }

    private fun rows(uri: Uri, columns: Array<String>, where: String? = null, values: Array<String>? = null, order: String? = null, each: (Cursor) -> Unit) {
        context.contentResolver.query(uri, columns, where, values, order)?.use { while (it.moveToNext()) each(it) }
    }

    private companion object { const val MAX_ROWS = 200 }
}
