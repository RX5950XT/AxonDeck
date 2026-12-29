import groovy.json.JsonSlurper
import java.net.URI
import java.security.MessageDigest
import javax.inject.Inject

plugins {
    id("com.android.application")
}

/* 「Hey Axon」用的 sherpa-onnx（Apache-2.0）：程式與模型都從官方發行頁抓，大小寫死雜湊，放在專案的 .gradle 底下不進版控 */

abstract class FetchTask : DefaultTask() {
    @get:Input abstract val address: Property<String>
    @get:Input abstract val sha256: Property<String>
    @get:OutputFile abstract val saved: RegularFileProperty

    @TaskAction
    fun fetch() {
        val file = saved.get().asFile
        if (file.isFile && hash(file) == sha256.get()) return
        URI(address.get()).toURL().openStream().use { input -> file.outputStream().use(input::copyTo) }
        val got = hash(file)
        if (got != sha256.get()) { file.delete(); throw GradleException("${file.name} 的雜湊不對：$got") }
    }

    private fun hash(file: File) = file.inputStream().use { input ->
        val digest = MessageDigest.getInstance("SHA-256")
        val part = ByteArray(1 shl 16)
        while (true) { val got = input.read(part); if (got < 0) break; digest.update(part, 0, got) }
        digest.digest().joinToString("") { "%02x".format(it) }
    }
}

abstract class WakeModelTask : DefaultTask() {
    @get:InputFile abstract val archive: RegularFileProperty
    @get:OutputDirectory abstract val folder: DirectoryProperty
    @get:Inject abstract val files: FileSystemOperations
    @get:Inject abstract val archives: ArchiveOperations

    @TaskAction
    fun unpack() {
        val names = mapOf("encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx" to "encoder.onnx", "decoder-epoch-13-avg-2-chunk-8-left-64.onnx" to "decoder.onnx", "joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx" to "joiner.onnx", "tokens.txt" to "tokens.txt")
        files.sync {
            from(archives.tarTree(archives.bzip2(archive))) {
                include { it.isDirectory || it.name in names }
                eachFile { path = "kws/${names[name]}" }
                includeEmptyDirs = false
            }
            into(folder)
        }
    }
}

val sherpa = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
val kept = rootDir.resolve(".gradle/axon-kws").apply { mkdirs() }
val fetchEngine = tasks.register<FetchTask>("fetchWakeEngine") {
    address = "$sherpa/v1.12.23/sherpa-onnx-static-link-onnxruntime-1.12.23.aar"
    sha256 = "a051bbb75282302f9b2703001232a4a24a8badd5d42ce2e387fd5fcacb1f7960"
    saved = kept.resolve("sherpa-onnx.aar")
}
val fetchModel = tasks.register<FetchTask>("fetchWakeModel") {
    address = "$sherpa/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2"
    sha256 = "68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6"
    saved = kept.resolve("model.tar.bz2")
}
val wakeModel = tasks.register<WakeModelTask>("wakeModel") { archive = fetchModel.flatMap { it.saved } }
androidComponents.onVariants { it.sources.assets?.addGeneratedSourceDirectory(wakeModel, WakeModelTask::folder) }

// 版號跟電腦版同一個，從 package.json 讀；2.1.0 → versionCode 20100
val appVersion = (JsonSlurper().parse(rootDir.resolve("../../package.json")) as Map<*, *>)["version"] as String
val versionParts = appVersion.split(".").map(String::toInt)

android {
    namespace = "app.axondeck.mobile"
    compileSdk = 37

    defaultConfig {
        applicationId = "app.axondeck.mobile"
        minSdk = 33
        targetSdk = 37
        versionCode = versionParts[0] * 10000 + versionParts[1] * 100 + versionParts[2]
        versionName = appVersion
        ndk { abiFilters += "arm64-v8a" }
    }

    // 正式金鑰放在專案外面，位置與密碼從環境變數來；沒有就用除錯金鑰，自己裝還是裝得起來
    val keystore = System.getenv("AXONDECK_KEYSTORE")?.let(::file)?.takeIf { it.isFile }
    signingConfigs {
        if (keystore != null) create("release") {
            storeFile = keystore
            storePassword = System.getenv("AXONDECK_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("AXONDECK_KEY_ALIAS") ?: "axondeck"
            keyPassword = System.getenv("AXONDECK_KEYSTORE_PASSWORD")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName(if (keystore != null) "release" else "debug")
        }
    }
    buildFeatures { buildConfig = true }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
    implementation(files(fetchEngine.flatMap { it.saved }))
    // 掃碼套件帶進來的 Fragment 太舊，跟權限詢問的寫法不合
    constraints { implementation("androidx.fragment:fragment:1.8.9") }
}
