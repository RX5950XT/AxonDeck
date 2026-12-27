plugins {
    id("com.android.application")
}

android {
    namespace = "app.axondeck.mobile"
    compileSdk = 37

    defaultConfig {
        applicationId = "app.axondeck.mobile"
        minSdk = 33
        targetSdk = 37
        versionCode = 1
        versionName = "1.0.0"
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
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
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
    // 掃碼套件帶進來的 Fragment 太舊，跟權限詢問的寫法不合
    constraints { implementation("androidx.fragment:fragment:1.8.9") }
}
