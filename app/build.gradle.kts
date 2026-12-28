plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.torogozstudio.scan"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.torogozstudio.scan"
        minSdk = 26
        targetSdk = 35
        versionCode = 63
        versionName = "1.45.0"
        // Solo procesadores de celulares: ML Kit trae librerías nativas y así el APK pesa menos
        ndk { abiFilters += listOf("arm64-v8a") } // solo teléfonos de 64 bits: APK más liviano
    }

    // Llave de firma: firma/torogoz.p12 (protegida con contraseña). La contraseña viene de la variable KS_PASS
    // (en GitHub es el secreto KEYSTORE_PASSWORD). Sin ella, el release se firma con la llave de depuración.
    val llave = rootProject.file("firma/torogoz.p12")
    val claveLlave: String? = System.getenv("KS_PASS")
    signingConfigs {
        create("torogoz") {
            if (llave.exists() && !claveLlave.isNullOrEmpty()) {
                storeFile = llave
                storeType = "PKCS12"
                storePassword = claveLlave
                keyAlias = "torogoz"
                keyPassword = claveLlave
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (llave.exists() && !claveLlave.isNullOrEmpty()) signingConfigs.getByName("torogoz")
                            else signingConfigs.getByName("debug")
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        buildConfig = true
    }
    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
    androidResources {
        // opencv.js ya es grande y comprimirlo no ayuda; así carga más rápido
        noCompress += listOf("js", "tflite", "onnx")
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")

    // ML Kit incluido en el APK: OCR y códigos funcionan sin internet desde la primera vez
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("androidx.fragment:fragment-ktx:1.8.5")
    implementation("com.google.android.gms:play-services-base:18.5.0")
    implementation("com.google.android.gms:play-services-mlkit-text-recognition:19.0.1")
    implementation("com.google.android.gms:play-services-mlkit-barcode-scanning:18.3.1")
    implementation("com.google.android.gms:play-services-mlkit-image-labeling:16.0.8")
    implementation("com.google.android.gms:play-services-mlkit-subject-segmentation:16.0.0-beta1")
    implementation("com.google.android.gms:play-services-mlkit-document-scanner:16.0.0-beta1")
    implementation("com.google.mlkit:segmentation-selfie:16.0.0-beta6")
    implementation("com.google.mediapipe:tasks-vision:0.10.21")
    implementation("com.google.mlkit:face-detection:16.1.7")
    implementation("com.google.ar:core:1.46.0")
    implementation("com.google.mlkit:digital-ink-recognition:18.1.0")
    implementation("com.google.mlkit:translate:17.0.3")
    implementation("com.google.mlkit:language-id:17.0.6")
    // modelos propios (UVDoc para alisar hojas) con ONNX Runtime
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.29.0")
}
