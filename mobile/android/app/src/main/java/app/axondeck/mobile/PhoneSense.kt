package app.axondeck.mobile

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.health.connect.AggregateRecordsGroupedByPeriodResponse
import android.health.connect.AggregateRecordsRequest
import android.health.connect.HealthConnectException
import android.health.connect.HealthConnectManager
import android.health.connect.LocalTimeRangeFilter
import android.health.connect.datatypes.StepsRecord
import android.os.Build
import android.os.OutcomeReceiver
import androidx.annotation.RequiresApi
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.Period
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

private typealias DaySteps = AggregateRecordsGroupedByPeriodResponse<Long>

/** 步數與藍牙裝置。權限由 [PhoneTools.ready] 先擋。 */
class PhoneSense(private val context: Context) {
    /* ── 步數 ── */

    /** 步數記在系統的「健康資料同步」：手機自己數的、手錶和別的 App 寫進去的，系統會去掉重複 */
    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    fun steps(days: Int): JSONObject {
        val first = LocalDate.now().minusDays(days.coerceIn(1, 7) - 1L)
        val range = LocalTimeRangeFilter.Builder().setStartTime(first.atStartOfDay()).setEndTime(LocalDateTime.now()).build()
        val request = AggregateRecordsRequest.Builder<Long>(range).addAggregationType(StepsRecord.STEPS_COUNT_TOTAL).build()
        val answer = CompletableFuture<List<DaySteps>>()
        val health = context.getSystemService(HealthConnectManager::class.java) ?: throw Refused("這支手機沒有「健康資料同步」")
        health.aggregateGroupByPeriod(request, Period.ofDays(1), context.mainExecutor, object : OutcomeReceiver<List<DaySteps>, HealthConnectException> {
            override fun onResult(result: List<DaySteps>) { answer.complete(result) }
            override fun onError(error: HealthConnectException) { answer.completeExceptionally(error) }
        })
        val counted = await(answer).associate { it.startTime.toLocalDate() to (it.get(StepsRecord.STEPS_COUNT_TOTAL) ?: 0L) }
        val rows = generateSequence(first) { it.plusDays(1) }.takeWhile { it <= LocalDate.now() }.map { it to (counted[it] ?: 0L) }.toList()
        return JSONObject().put("今天", rows.last().second).put("每天", JSONArray(rows.map { (day, count) -> JSONObject().put("date", day.toString()).put("steps", count) }))
            .put("說明", "以前沒有 App 在記步數的話，手機從打開「步數」那一刻才開始數，更早的會是 0")
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private fun await(answer: CompletableFuture<List<DaySteps>>) = try { answer.get(15, TimeUnit.SECONDS) } catch (error: ExecutionException) {
        val denied = (error.cause as? HealthConnectException)?.errorCode == HealthConnectException.ERROR_SECURITY
        throw Refused(if (denied) "App 收起來時讀不到步數：請使用者打開手機的 AxonDeck，或到系統的「健康資料同步」允許在背景存取" else "手機讀不到步數：${error.cause?.message}")
    } catch (_: TimeoutException) { throw Refused("手機太久沒有回步數，再試一次") }

    /* ── 藍牙 ── */

    @SuppressLint("MissingPermission")
    fun bluetooth(scan: Boolean): JSONObject {
        val radio = context.getSystemService(BluetoothManager::class.java)?.adapter ?: throw Refused("這支手機沒有藍牙")
        if (!radio.isEnabled) throw Refused("手機的藍牙關著")
        val paired = radio.bondedDevices.sortedByDescending(::linked)
        val said = JSONObject().put("配對過的", JSONArray(paired.map { row(it).put("connected", linked(it)).put("battery", battery(it) ?: JSONObject.NULL) }))
        if (!scan) return said
        val (named, unnamed) = nearby(radio).partition { (device) -> device.name != null }
        return said.put("附近的", JSONArray(named.sortedByDescending { it.second }.take(MAX_NEAR).map { (device, signal) -> row(device).put("signal_dbm", signal) }))
            .put("附近沒有名字的", unnamed.size)
    }

    @SuppressLint("MissingPermission")
    private fun row(device: BluetoothDevice) = JSONObject().put("name", device.alias ?: device.name ?: "（沒有名字）").put("kind", kind(device.bluetoothClass?.majorDeviceClass))

    /** 找附近的要十二秒左右；數字越接近 0 越近 */
    @SuppressLint("MissingPermission")
    private fun nearby(radio: BluetoothAdapter): List<Pair<BluetoothDevice, Int>> {
        val found = ConcurrentHashMap<String, Pair<BluetoothDevice, Int>>()
        val over = CountDownLatch(1)
        val listener = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.action == BluetoothAdapter.ACTION_DISCOVERY_FINISHED) { over.countDown(); return }
                val device = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java) ?: return
                found[device.address] = device to intent.getShortExtra(BluetoothDevice.EXTRA_RSSI, Short.MIN_VALUE).toInt()
            }
        }
        context.registerReceiver(listener, IntentFilter(BluetoothDevice.ACTION_FOUND).apply { addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED) })
        try {
            if (!radio.startDiscovery()) throw Refused("手機現在沒辦法找附近的藍牙，等一下再試")
            over.await(20, TimeUnit.SECONDS)
        } finally {
            radio.cancelDiscovery()
            context.unregisterReceiver(listener)
        }
        return found.values.toList()
    }

    /** 連線中與電量，Android 沒有開放正式的查法；哪天查不到就當作不知道 */
    private fun linked(device: BluetoothDevice) = hidden(device, "isConnected") as? Boolean ?: false
    private fun battery(device: BluetoothDevice) = (hidden(device, "getBatteryLevel") as? Int)?.takeIf { it in 0..100 }
    private fun hidden(device: BluetoothDevice, name: String): Any? = runCatching { BluetoothDevice::class.java.getMethod(name).invoke(device) }.getOrNull()

    private fun kind(major: Int?) = when (major) {
        BluetoothClass.Device.Major.AUDIO_VIDEO -> "耳機、喇叭或電視"
        BluetoothClass.Device.Major.WEARABLE -> "手錶或穿戴裝置"
        BluetoothClass.Device.Major.PHONE -> "手機"
        BluetoothClass.Device.Major.COMPUTER -> "電腦"
        BluetoothClass.Device.Major.PERIPHERAL -> "鍵盤、滑鼠或手把"
        BluetoothClass.Device.Major.HEALTH -> "健康裝置"
        BluetoothClass.Device.Major.IMAGING -> "印表機或相機"
        else -> "其他"
    }

    private companion object { const val MAX_NEAR = 30 }
}
