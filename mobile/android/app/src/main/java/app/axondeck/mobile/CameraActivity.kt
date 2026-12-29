package app.axondeck.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.ImageReader
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.provider.MediaStore
import android.util.Base64
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.widget.FrameLayout
import android.widget.TextView
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.CompletableFuture

/** Axon 要拍照：打開鏡頭、對焦、拍一張、自己關掉。畫面上看得到正在拍什麼，按返回或點一下就取消。 */
class CameraActivity : Activity() {
    private val thread = HandlerThread("axon-camera").apply { start() }
    private val worker by lazy { Handler(thread.looper) }
    private var camera: CameraDevice? = null
    private var reader: ImageReader? = null
    private lateinit var preview: TextureView
    /** 上一張的畫面晚收時，不能動到下一張在等的 */
    private val mine = waiting

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        // 太晚才點通知：已經沒有人在等這張照片
        if (mine == null || mine.isDone) return finishAndRemoveTask()
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        preview = TextureView(this)
        val frame = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(preview)
            addView(TextView(context).apply {
                text = "Axon 正在拍照，點一下取消"
                setTextColor(Color.WHITE)
                textSize = 18f
                gravity = Gravity.CENTER
            }, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM).apply { bottomMargin = (96 * resources.displayMetrics.density).toInt() })
            setOnClickListener { fail("使用者按了取消") }
        }
        setContentView(frame)
        preview.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) { runCatching { open(surface) }.onFailure { broken("鏡頭打不開", it) } }
            override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {}
            override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}
            override fun onSurfaceTextureDestroyed(surface: SurfaceTexture) = true
        }
    }

    @SuppressLint("MissingPermission")
    private fun open(texture: SurfaceTexture) {
        val manager = getSystemService(CameraManager::class.java)
        val facing = if (intent.getBooleanExtra("front", false)) CameraCharacteristics.LENS_FACING_FRONT else CameraCharacteristics.LENS_FACING_BACK
        val id = manager.cameraIdList.firstOrNull { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == facing } ?: return fail("手機沒有這一顆鏡頭")
        val about = manager.getCameraCharacteristics(id)
        val sizes = about.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: return fail("鏡頭不能用")
        val photo = sizes.getOutputSizes(ImageFormat.JPEG).filter { it.width <= 4100 }.maxBy { it.width.toLong() * it.height }
        val ratio = photo.width.toFloat() / photo.height
        val view = sizes.getOutputSizes(SurfaceTexture::class.java).filter { it.width <= 1920 }.minWith(compareBy<Size> { Math.abs(it.width.toFloat() / it.height - ratio) }.thenByDescending { it.width })
        texture.setDefaultBufferSize(view.width, view.height)
        val turned = about.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
        // 鏡頭是橫的、手機是直的：照比例擺，預覽才不會被拉長
        preview.layoutParams = FrameLayout.LayoutParams(resources.displayMetrics.widthPixels, resources.displayMetrics.widthPixels * view.width / view.height, Gravity.CENTER)
        val shots = ImageReader.newInstance(photo.width, photo.height, ImageFormat.JPEG, 1).also { reader = it }
        shots.setOnImageAvailableListener({ source -> source.acquireNextImage().use { image -> save(ByteArray(image.planes[0].buffer.remaining()).also(image.planes[0].buffer::get)) } }, worker)
        manager.openCamera(id, object : CameraDevice.StateCallback() {
            override fun onOpened(device: CameraDevice) { camera = device; runCatching { shoot(device, Surface(texture), shots.surface, turned) }.onFailure { broken("鏡頭打不開", it) } }
            override fun onDisconnected(device: CameraDevice) { device.close(); fail("鏡頭被別的 App 拿走了") }
            override fun onError(device: CameraDevice, code: Int) { device.close(); fail("鏡頭打不開（代碼 $code）") }
        }, worker)
    }

    private fun shoot(device: CameraDevice, screen: Surface, photo: Surface, turned: Int) {
        val request = { kind: Int, target: Surface ->
            device.createCaptureRequest(kind).apply {
                addTarget(target)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                set(CaptureRequest.JPEG_ORIENTATION, turned)
            }.build()
        }
        device.createCaptureSession(SessionConfiguration(SessionConfiguration.SESSION_REGULAR, listOf(OutputConfiguration(screen), OutputConfiguration(photo)), worker::post, object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(session: CameraCaptureSession) {
                session.setRepeatingRequest(request(CameraDevice.TEMPLATE_PREVIEW, screen), null, worker)
                // 讓它先對好焦、調好亮度，也讓使用者看得到要拍什麼
                worker.postDelayed({ runCatching { session.capture(request(CameraDevice.TEMPLATE_STILL_CAPTURE, photo), null, worker) }.onFailure { broken("沒有拍成", it) } }, SETTLE_MS)
            }
            override fun onConfigureFailed(session: CameraCaptureSession) = fail("鏡頭設定失敗")
        }))
    }

    private fun save(bytes: ByteArray) = try {
        val values = ContentValues().apply { put(MediaStore.Images.Media.DISPLAY_NAME, "Axon-${System.currentTimeMillis()}.jpg"); put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg"); put(MediaStore.Images.Media.RELATIVE_PATH, "DCIM/AxonDeck") }
        val uri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: throw Refused("照片存不進手機")
        (contentResolver.openOutputStream(uri) ?: throw Refused("照片存不進手機")).use { it.write(bytes) }
        val path = contentResolver.query(uri, arrayOf(MediaStore.Images.Media.DATA), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }.orEmpty()
        // 解碼時會照照片裡記的方向轉正
        val small = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            decoder.setTargetSampleSize(maxOf(1, maxOf(info.size.width, info.size.height) / 1400))
        }
        val jpeg = ByteArrayOutputStream().also { small.compress(Bitmap.CompressFormat.JPEG, 82, it) }.toByteArray()
        finishWith { it.complete(JSONObject().put("path", path).put("jpeg", Base64.encodeToString(jpeg, Base64.NO_WRAP))) }
    } catch (error: Exception) { broken("照片存不起來", error) }

    private fun broken(words: String, error: Throwable) {
        android.util.Log.w("AxonDeck", words, error)
        fail((error as? Refused)?.message ?: "$words（${error.javaClass.simpleName}）")
    }

    private fun fail(words: String) = finishWith { it.completeExceptionally(Refused(words)) }
    private fun finishWith(answer: (CompletableFuture<JSONObject>) -> Unit) {
        mine?.let(answer)
        runOnUiThread { finishAndRemoveTask() }
    }

    override fun onStop() {
        super.onStop()
        if (!isFinishing) fail("拍到一半畫面被切走了")
    }

    override fun onDestroy() {
        fail("使用者關掉了相機")
        camera?.close()
        reader?.close()
        thread.quitSafely()
        super.onDestroy()
    }

    companion object {
        private const val SETTLE_MS = 1500L
        /** 正在等照片的那一次；已經有答案的，再填也不會變 */
        @Volatile var waiting: CompletableFuture<JSONObject>? = null
    }
}
