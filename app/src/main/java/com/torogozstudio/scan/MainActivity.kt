package com.torogozstudio.scan

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageInstaller
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.fragment.app.FragmentActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import android.view.WindowManager
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.common.moduleinstall.ModuleInstall
import com.google.android.gms.common.moduleinstall.ModuleInstallRequest
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import org.json.JSONArray
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.IsoDep
import android.nfc.tech.MifareClassic
import android.nfc.tech.MifareUltralight
import android.nfc.tech.Ndef
import android.nfc.tech.NdefFormatable
import org.json.JSONObject
import java.util.concurrent.Executors
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Documenta: la interfaz y el procesamiento (OpenCV.js) viven en assets/www y corren
 * dentro de un WebView, sin internet. Esta actividad pone lo nativo:
 *  - la cámara del teléfono a resolución completa y la galería (selección múltiple)
 *  - guardar el PDF en Descargas o compartirlo
 *  - el botón Atrás entre pantallas
 *  - actualizarse sola desde GitHub (version.json + APK del release), como Validador Etiquetas
 */
class MainActivity : FragmentActivity() {
    @Volatile private var toque: com.google.mediapipe.tasks.vision.interactivesegmenter.InteractiveSegmenter? = null

    private lateinit var web: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var cameraUri: Uri? = null
    private var apkPendiente: File? = null

    // OCR y códigos: una sola cola, para no saturar el teléfono
    private val hilo = Executors.newSingleThreadExecutor()
    private lateinit var raiz: FrameLayout
    private lateinit var barraAbajo: android.view.View
    private var accionPendiente: String? = null
    private val pedirAvisos = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        js("window.nativeNotify && window.nativeNotify(${ok})")
    }
    private val hiloTr = Executors.newSingleThreadExecutor()
    private var voz: android.speech.tts.TextToSpeech? = null
    private var vozLista = false
    private val lectorTexto by lazy { TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS) }
    /** Qué hay en la foto (ML Kit, unas 400 cosas: perro, comida, carro, documento…), traducido al español */
    private val etiquetador by lazy { com.google.mlkit.vision.label.ImageLabeling.getClient(com.google.mlkit.vision.label.defaults.ImageLabelerOptions.Builder().setConfidenceThreshold(0.7f).build()) }
    private val traducEtiq by lazy { getSharedPreferences("etiquetas_es", MODE_PRIVATE) }
    private fun etiquetasEs(ingles: List<String>): List<String> {
        val faltan = ingles.filter { traducEtiq.getString(it, null) == null }
        if (faltan.isNotEmpty()) try {
            val tr = com.google.mlkit.nl.translate.Translation.getClient(com.google.mlkit.nl.translate.TranslatorOptions.Builder()
                .setSourceLanguage(com.google.mlkit.nl.translate.TranslateLanguage.ENGLISH).setTargetLanguage(com.google.mlkit.nl.translate.TranslateLanguage.SPANISH).build())
            try {
                Tasks.await(tr.downloadModelIfNeeded(), 60, java.util.concurrent.TimeUnit.SECONDS)
                val ed = traducEtiq.edit()
                for (e in faltan) ed.putString(e, Tasks.await(tr.translate(e), 10, java.util.concurrent.TimeUnit.SECONDS).lowercase())
                ed.apply()
            } finally { tr.close() }
        } catch (e: Exception) { /* sin traducción todavía: se guardan en inglés y se reintenta otra vez */ }
        return ingles.map { traducEtiq.getString(it, null) ?: it.lowercase() }
    }
    private fun etiquetar(img: InputImage): JSONArray {
        val out = JSONArray()
        try {
            val ls = Tasks.await(etiquetador.process(img), 15, java.util.concurrent.TimeUnit.SECONDS)
            val en = ls.sortedByDescending { it.confidence }.take(8).map { it.text }
            val es = etiquetasEs(en)
            for (i in en.indices) out.put(JSONArray().put(es[i]).put(en[i]))
        } catch (e: Exception) {}
        return out
    }
    /** Lector preciso (PP-OCRv6): se abre la primera vez que se usa y se cierra si falta memoria */
    @Volatile private var lectorFino: LectorFino? = null
    @Synchronized private fun lectorPreciso(): LectorFino {
        lectorFino?.let { return it }
        val d = modelos.ruta("textodet") ?: throw IllegalStateException("Falta descargar el lector preciso")
        val r = modelos.ruta("textorec") ?: throw IllegalStateException("Falta descargar el lector preciso")
        return LectorFino(d, r, Runtime.getRuntime().availableProcessors().coerceIn(2, 4)).also { lectorFino = it }
    }
    /** Lee con PP-OCRv6 y arma lo mismo que ML Kit: texto con renglones juntos o separados, renglones y palabras con su lugar */
    private fun leerPreciso(bmp0: Bitmap, lineas: JSONArray, palabras: JSONArray): String {
        val k = minOf(1f, 2400f / maxOf(bmp0.width, bmp0.height))
        val bmp = if (k < 1f) Bitmap.createScaledBitmap(bmp0, (bmp0.width * k).toInt(), (bmp0.height * k).toInt(), true) else bmp0
        val w = bmp.width; val h = bmp.height; val px = IntArray(w * h); bmp.getPixels(px, 0, w, 0, 0, w, h)
        if (bmp !== bmp0) bmp.recycle()
        val ren = lectorPreciso().leer(LectorFino.Imagen(px, w, h), 500, 90000)
        val sb = StringBuilder(); var cy = -1f; var alto = 0f
        for (r in ren) {
            val c = r.caja; val ca = kotlin.math.abs(kotlin.math.cos(c.ang)); val sa = kotlin.math.abs(kotlin.math.sin(c.ang))
            val bw = c.largo * ca + c.alto * sa; val bh = c.largo * sa + c.alto * ca
            val x0 = c.cx - bw / 2; val y0 = c.cy - bh / 2
            lineas.put(JSONArray().put(r.texto).put(x0 / w).put(y0 / h).put(bw / w).put(bh / h))
            // palabras: el ancho del renglón repartido según las letras
            val total = r.texto.length.coerceAtLeast(1); var pos = 0
            for (pal in r.texto.split(' ')) { if (pal.isNotEmpty()) palabras.put(JSONArray().put(pal).put((x0 + bw * pos / total) / w).put(y0 / h).put(bw * pal.length / total / w).put(bh / h)); pos += pal.length + 1 }
            // el mismo renglón de la hoja (varias cajas a la misma altura) va junto, separado por espacio
            if (cy >= 0 && kotlin.math.abs(c.cy - cy) < 0.5f * maxOf(alto, c.alto)) sb.append(' ') else if (sb.isNotEmpty()) sb.append('\n')
            sb.append(r.texto); cy = c.cy; alto = c.alto
        }
        return sb.toString()
    }
    private val lectorCodigos by lazy { BarcodeScanning.getClient() }

    private val takePicture = registerForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = cameraUri
        deliver(if (ok && uri != null) arrayOf(uri) else null)
    }
    private val pickMany = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        deliver(if (uris.isNullOrEmpty()) null else uris.toTypedArray())
    }
    /** Escáner de documentos de Google (ML Kit): detecta y recorta la hoja con IA */
    @Volatile private var centroDp = 0f
    @Volatile private var destino: JSONObject? = null

    /** Archivo de respaldo elegido una vez; después se reescribe solo */
    private val elegirRespaldo = registerForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        if (uri == null) { js("window.nativeBackupFile && window.nativeBackupFile('')"); return@registerForActivityResult }
        runCatching { contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION) }
        getSharedPreferences("respaldo", MODE_PRIVATE).edit().putString("uri", uri.toString()).apply()
        val n = runCatching { contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0) else "" } }.getOrNull() ?: "respaldo"
        js("window.nativeBackupFile && window.nativeBackupFile(${JSONObject.quote(n)})")
    }

    private val escanerGoogle = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { r ->
        if (r.resultCode != RESULT_OK) { js("window.nativeGScan && window.nativeGScan(null)"); return@registerForActivityResult }
        val res = com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult.fromActivityResultIntent(r.data)
        val uris = res?.pages?.map { it.imageUri } ?: emptyList()
        if (uris.isEmpty()) js("window.nativeGScan && window.nativeGScan(null)") else copiarYAvisar(uris, "gscan", "image/jpeg")
    }

    private val pickOne = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        deliver(if (uri == null) null else arrayOf(uri))
    }

    // Permiso de cámara: para el visor en vivo (getUserMedia) y para la cámara del sistema
    private var alPermitir: ((Boolean) -> Unit)? = null
    private val pedirCamara = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        val f = alPermitir; alPermitir = null; f?.invoke(ok)
    }
    private fun conCamara(accion: (Boolean) -> Unit) {
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.CAMERA) == android.content.pm.PackageManager.PERMISSION_GRANTED) accion(true)
        else { alPermitir = accion; pedirCamara.launch(android.Manifest.permission.CAMERA) }
    }

    private fun deliver(result: Array<Uri>?) {
        fileCallback?.onReceiveValue(result)
        fileCallback = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Pide a Google Play los modelos de texto y códigos (solo se descargan una vez)
        try {
            ModuleInstall.getClient(this).installModules(
                ModuleInstallRequest.newBuilder().addApi(lectorTexto).addApi(lectorCodigos).addApi(etiquetador).build()
            )
        } catch (e: Throwable) { }

        // Pantalla completa de borde a borde; el contenido se separa de las barras del sistema
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val root = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#0B6B47")) }
        raiz = root
        web = WebView(this)
        web.setBackgroundColor(Color.parseColor("#0B6B47")) // sin destello blanco mientras carga
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        barraAbajo = android.view.View(this).apply { setBackgroundColor(Color.parseColor("#0B6B47")) }
        root.addView(barraAbajo, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, android.view.Gravity.BOTTOM))
        setContentView(root)
        avisarCierreAnterior()
        WindowCompat.getInsetsController(window, root).isAppearanceLightStatusBars = false
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val abajo = maxOf(bars.bottom, ime.bottom)
            v.setPadding(bars.left, bars.top, bars.right, abajo)
            // cuánto hay que bajar el logo de la pantalla de carga para que quede en el centro de la pantalla
            centroDp = (bars.bottom - bars.top) / 2f / resources.displayMetrics.density
            // la franja de abajo ocupa el espacio de la barra de navegación (por fuera del padding)
            (barraAbajo.layoutParams as FrameLayout.LayoutParams).apply { height = abajo; bottomMargin = -abajo }
            barraAbajo.requestLayout()
            WindowInsetsCompat.CONSUMED
        }
        root.clipToPadding = false

        // Los archivos de assets/www se sirven desde un origen https propio (IndexedDB, Workers, etc.)
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .addPathHandler("/shared/", WebViewAssetLoader.InternalStoragePathHandler(this, File(cacheDir, "shared").apply { mkdirs() }))
            .build()

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mediaPlaybackRequiresUserGesture = false
        }
        web.addJavascriptInterface(Bridge(), "AndroidBridge")

        web.webViewClient = object : WebViewClient() {
            // si el motor de la pantalla se queda sin memoria, Android cerraría la app: se vuelve a abrir
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                Toast.makeText(this@MainActivity, "Se acabó la memoria con esa foto. Prueba de nuevo o con una foto más pequeña.", Toast.LENGTH_LONG).show()
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                recreate()
                return true
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assetLoader.shouldInterceptRequest(request.url)?.also {
                    // el motor de imagen se compila mientras se descarga (más rápido) solo con este tipo
                    if (request.url.path?.endsWith(".wasm") == true) it.mimeType = "application/wasm"
                }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") return false
                // enlaces externos: al navegador
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                return true
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            // Visor en vivo: la página pide la cámara con getUserMedia
            override fun onPermissionRequest(request: android.webkit.PermissionRequest) {
                runOnUiThread {
                    if (!request.resources.contains(android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE)) { request.deny(); return@runOnUiThread }
                    conCamara { ok -> if (ok) request.grant(arrayOf(android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE)) else request.deny() }
                }
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                fileCallback?.onReceiveValue(null) // por si quedó una pendiente
                fileCallback = filePathCallback
                val tipos = params.acceptTypes.filter { it.isNotBlank() }
                // Solo se filtra cuando todos los tipos son PDF o todos son imágenes;
                // .zip, Office y certificados (.p12) llegan con tipos distintos según la app
                val mime = when {
                    tipos.isNotEmpty() && tipos.all { it.contains("pdf") } -> "application/pdf"
                    tipos.isEmpty() || tipos.all { it.startsWith("image") } -> "image/*"
                    else -> "*/*"
                }
                return try {
                    if (params.isCaptureEnabled && mime == "image/*") {
                        // Cámara del teléfono: la foto se guarda completa, sin reducir
                        conCamara { ok ->
                            if (!ok) {
                                deliver(null)
                                Toast.makeText(this@MainActivity, "Documenta necesita permiso de cámara para tomar fotos", Toast.LENGTH_LONG).show()
                                return@conCamara
                            }
                            try {
                                val dir = File(cacheDir, "camera").apply { mkdirs() }
                                dir.listFiles()?.forEach { it.delete() }
                                val file = File(dir, "foto_${System.currentTimeMillis()}.jpg")
                                val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", file)
                                cameraUri = uri
                                takePicture.launch(uri)
                            } catch (e: Exception) { deliver(null) }
                        }
                    } else if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        pickMany.launch(mime)
                    } else {
                        pickOne.launch(mime)
                    }
                    true
                } catch (e: Exception) {
                    deliver(null)
                    Toast.makeText(this@MainActivity, "No se pudo abrir: ${e.message}", Toast.LENGTH_LONG).show()
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                web.evaluateJavascript("(window.__androidBack && window.__androidBack()) ? 'yes' : 'no'") { r ->
                    if (r != "\"yes\"") {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        accionPendiente = accionDe(intent)
        if (savedInstanceState == null) recibirArchivos(intent)
        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    private fun accionDe(i: Intent?): String? = when (i?.action) {
        "$packageName.SCAN" -> "scan"
        "$packageName.QR" -> "qr"
        "$packageName.DOC" -> i.getStringExtra("doc")?.let { "doc:$it" }
        else -> null
    }

    /** Copia lo que otra app abrió o compartió con Documenta y avisa a la página */
    private fun recibirArchivos(i: Intent?) {
        if (i == null) return
        val uris = ArrayList<Uri>()
        when (i.action) {
            Intent.ACTION_VIEW -> i.data?.let { uris.add(it) }
            Intent.ACTION_SEND -> (if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else @Suppress("DEPRECATION") i.getParcelableExtra(Intent.EXTRA_STREAM))?.let { uris.add(it) }
            Intent.ACTION_SEND_MULTIPLE -> (if (Build.VERSION.SDK_INT >= 33) i.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java) else @Suppress("DEPRECATION") i.getParcelableArrayListExtra(Intent.EXTRA_STREAM))?.let { uris.addAll(it) }
            else -> return
        }
        if (uris.isEmpty()) return
        copiarYAvisar(uris, "open", i.type)
    }

    /** Copia los archivos a la carpeta compartida con la página y le avisa con la acción dada */
    private fun copiarYAvisar(uris: List<Uri>, accion: String, tipoIntent: String?) {
        Thread {
            val dir = File(cacheDir, "shared").apply { mkdirs() }
            dir.listFiles()?.forEach { it.delete() }
            val nombres = ArrayList<String>()
            uris.forEachIndexed { n, uri ->
                try {
                    var nombre = "archivo_${n + 1}"
                    runCatching {
                        contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst() && !c.isNull(0)) nombre = c.getString(0) }
                    }
                    if (uri.scheme == "file") uri.lastPathSegment?.let { nombre = it }
                    nombre = nombre.replace(Regex("[\\\\/:*?\"<>|#%]+"), "-").trim().ifEmpty { "archivo_${n + 1}" }
                    val tipo = contentResolver.getType(uri) ?: tipoIntent ?: ""
                    if (!nombre.contains('.')) nombre += when { tipo.contains("pdf") -> ".pdf"; tipo.contains("png") -> ".png"; tipo.startsWith("image") -> ".jpg"; else -> "" }
                    val f = File(dir, "${n + 1}_$nombre")
                    contentResolver.openInputStream(uri)?.use { inp -> f.outputStream().use { inp.copyTo(it) } } ?: return@forEachIndexed
                    nombres.add(f.name)
                } catch (e: Exception) { }
            }
            runOnUiThread {
                if (nombres.isEmpty()) { Toast.makeText(this, "No se pudo abrir el archivo", Toast.LENGTH_LONG).show(); return@runOnUiThread }
                accionPendiente = "$accion:" + JSONArray(nombres).toString()
                js("window.__appAction && window.__appAction()")
            }
        }.start()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        recibirArchivos(intent)
        val a = accionDe(intent) ?: return
        accionPendiente = a
        js("window.__appAction && window.__appAction()")
    }

    override fun onConfigurationChanged(c: android.content.res.Configuration) {
        super.onConfigurationChanged(c)
        js("window.__sysTheme && window.__sysTheme(${esOscuro()})")
    }

    private fun esOscuro() = (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES

    override fun onPause() {
        super.onPause()
        // sensores y NFC se apagan al salir de la app y vuelven al regresar
        sensorEsc?.let { sensores().unregisterListener(it) }; sensorEsc = null
        if (nfcActivo) try { NfcAdapter.getDefaultAdapter(this)?.disableReaderMode(this) } catch (e: Exception) {}
    }

    /* ---------------- brújula y medidor de luz ---------------- */

    private var sensorEsc: SensorEventListener? = null
    @Volatile private var sensorTipo = ""
    private fun sensores() = getSystemService(SENSOR_SERVICE) as SensorManager

    private fun iniciarSensor(tipo: String) {
        val sm = sensores()
        sensorEsc?.let { sm.unregisterListener(it) }; sensorEsc = null; sensorTipo = tipo
        if (tipo == "light") {
            val s = sm.getDefaultSensor(Sensor.TYPE_LIGHT) ?: return
            var t = 0L
            val l = object : SensorEventListener {
                override fun onSensorChanged(e: SensorEvent) {
                    val ahora = System.currentTimeMillis(); if (ahora - t < 150) return; t = ahora
                    js("window.nativeSensor && nativeSensor('light',[${e.values[0]}])")
                }
                override fun onAccuracyChanged(s: Sensor, a: Int) {}
            }
            sm.registerListener(l, s, SensorManager.SENSOR_DELAY_UI); sensorEsc = l
        } else if (tipo == "compass") {
            val ac = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) ?: return
            val mg = sm.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD) ?: return
            val g = FloatArray(3); val m = FloatArray(3); var tieneG = false; var tieneM = false
            var precision = 3; var t = 0L
            val R = FloatArray(9); val R2 = FloatArray(9); val o = FloatArray(3)
            val l = object : SensorEventListener {
                override fun onSensorChanged(e: SensorEvent) {
                    // filtro suave para que la aguja no tiemble (el X7c no tiene giroscopio)
                    val a = 0.15f
                    if (e.sensor.type == Sensor.TYPE_ACCELEROMETER) { for (i in 0..2) g[i] = if (tieneG) g[i] + a * (e.values[i] - g[i]) else e.values[i]; tieneG = true }
                    else { for (i in 0..2) m[i] = if (tieneM) m[i] + a * (e.values[i] - m[i]) else e.values[i]; tieneM = true }
                    val ahora = System.currentTimeMillis(); if (!tieneG || !tieneM || ahora - t < 60) return; t = ahora
                    if (!SensorManager.getRotationMatrix(R, null, g, m)) return
                    // de pie (como para tomar foto): se mide hacia donde apunta la cámara
                    val dePie = Math.abs(g[2]) < 5f
                    if (dePie) SensorManager.remapCoordinateSystem(R, SensorManager.AXIS_X, SensorManager.AXIS_Z, R2) else System.arraycopy(R, 0, R2, 0, 9)
                    SensorManager.getOrientation(R2, o)
                    val az = ((Math.toDegrees(o[0].toDouble()) + 360) % 360)
                    val campo = Math.sqrt((m[0] * m[0] + m[1] * m[1] + m[2] * m[2]).toDouble())
                    js("window.nativeSensor && nativeSensor('compass',[$az,$precision,${if (dePie) 1 else 0},$campo])")
                }
                override fun onAccuracyChanged(s: Sensor, a: Int) { if (s.type == Sensor.TYPE_MAGNETIC_FIELD) precision = a }
            }
            sm.registerListener(l, ac, SensorManager.SENSOR_DELAY_GAME); sm.registerListener(l, mg, SensorManager.SENSOR_DELAY_GAME); sensorEsc = l
        }
    }

    /* ---------------- NFC ---------------- */

    @Volatile private var uvSes: ai.onnxruntime.OrtSession? = null
    @Volatile private var birSes: ai.onnxruntime.OrtSession? = null
    @Volatile private var birKey = ""
    /** Modelos que van juntos: se descargan y se borran como uno solo */
    private val grupos = mapOf("sam2" to listOf("sam2enc", "sam2dec"), "texto" to listOf("textodet", "textorec"))
    @Volatile private var samEnc: ai.onnxruntime.OrtSession? = null
    @Volatile private var samDec: ai.onnxruntime.OrtSession? = null
    @Volatile private var samKey = ""
    private var samEmb: List<Pair<java.nio.FloatBuffer, LongArray>> = emptyList()
    @Volatile private var daSes: ai.onnxruntime.OrtSession? = null
    @Volatile private var oriSes: ai.onnxruntime.OrtSession? = null
    private fun cerrarSam() { try { samEnc?.close(); samDec?.close() } catch (e: Exception) {}; samEnc = null; samDec = null; samKey = ""; samEmb = emptyList() }

    /** Si Android pide memoria, se suelta el modelo grande (se vuelve a cargar en el próximo uso) */
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW || level == android.content.ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) {
            hiloModelos.execute { try { birSes?.close() } catch (e: Exception) {}; birSes = null; birKey = ""; cerrarSam(); try { daSes?.close() } catch (e: Exception) {}; daSes = null }
            synchronized(this) { try { lectorFino?.close() } catch (e: Exception) {}; lectorFino = null }
        }
    }
    /** Modelos que se descargan la primera vez que se usan (repositorio kevinporsv/torogoz-modelos) */
    private val catalogo = mapOf(
            "uvdoc" to ModelStore.Modelo("Alisar hojas con IA", "uvdoc/uvdoc_grid.onnx", "9e15ad6fc0a598d4e71e8e4066ef803cfdac5582e5a08e463d075b44e456849c", 31600799L),
            "birefnet" to ModelStore.Modelo("Quitar fondo en máxima calidad", "birefnet/birefnet_lite_768.onnx", "f2eb71cc0f11a93ad0691edeb7db1416b85a239a43c35ed21491ffc916702eb2", 180853348L),
            "birefnet1024" to ModelStore.Modelo("Quitar fondo, calidad máxima", "birefnet/birefnet_lite_1024.onnx", "f15dbc0e63b76ba07025181593a588fb2a8fa107abf4c014c3fb1d8402bf5876", 180853348L),
            "migan" to ModelStore.Modelo("Borrador mágico: bueno", "migan/migan_pipeline_v2.onnx", "6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b", 28079181L),
            "lama" to ModelStore.Modelo("Borrador mágico: máximo", "lama/lama_fp32.onnx", "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6", 208044816L),
            "sam2enc" to ModelStore.Modelo("Seleccionar tocando (análisis)", "sam2/sam2_tiny_encoder_int8.onnx", "bb93629d897c07493b3df46b1e40b2a27c9211f0ae623c748c6e801910bd730c", 53002795L),
            "sam2dec" to ModelStore.Modelo("Seleccionar tocando (toques)", "sam2/sam2_tiny_decoder.onnx", "63584aef6183aa030df71fcef826fab3a55ab32853c3c075cf3d7cda6d6ca106", 21162352L),
            "esrgan" to ModelStore.Modelo("Mejorar fotos: nítido", "esrgan/realesr_general_x4v3_t128.onnx", "a7cd14832b3fb84623c688c841c41b829ff62873b89bdc89943e6e1a1a8420c1", 4876685L),
            "swin2sr" to ModelStore.Modelo("Mejorar fotos: natural", "swin2sr/swin2sr_realworld_x4.onnx", "987d88b356554161cbb8f67b7a8f4162cad6dc147839c344e3d5142140f25d6f", 53827735L),
            "docaligner" to ModelStore.Modelo("Bordes de documentos", "docaligner/docaligner-fastvit-sa24.onnx", "7f9f5a8935b2eb22b3ee0245d34996063f54562df390d34714af2d76928695bc", 83084930L),
            "ddcolor" to ModelStore.Modelo("Colorear fotos", "ddcolor/ddcolor_tiny.onnx", "2d8271184b846896ba5484c9d5efb5f841d1b77a8932df73f83e5e4510629a73", 135612400L),
            "docori" to ModelStore.Modelo("Girar páginas solas", "docori/pplcnet_doc_ori.onnx", "d85b3185075afca1a83157f73eac2e52b598d72e9d47dd19cc4a2f3605e23e3f", 6715311L),
            "textodet" to ModelStore.Modelo("Lector preciso (renglones)", "ppocrv6/ppocrv6_det_small.onnx", "be0afc58e0ae9528c6acdfeedcca3be2dfdfae56ae4714e47bc7157801670d5b", 4959952L),
            "textorec" to ModelStore.Modelo("Lector preciso (letras)", "ppocrv6/ppocrv6_rec_medium_latin.onnx", "7fe44d41bb32ccb76e207288f04232a8ba75e46b50b3148c41d23d7842f89b83", 31099194L)
        )
    private val modelos by lazy { ModelStore(this, catalogo) }
    private val hiloModelos = Executors.newSingleThreadExecutor()
    @Volatile private var nfcActivo = false
    @Volatile private var nfcEscribir: NdefMessage? = null

    private fun iniciarNfc() {
        val a = NfcAdapter.getDefaultAdapter(this) ?: return
        val f = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V
        val extras = Bundle().apply { putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 300) }
        try { a.enableReaderMode(this, { tag -> tagLeida(tag) }, f, extras) } catch (e: Exception) {}
    }

    private fun hex(b: ByteArray?) = b?.joinToString(":") { "%02X".format(it) } ?: ""

    private fun tagLeida(tag: Tag) {
        val msg = nfcEscribir
        if (msg != null) {
            val r = JSONObject()
            try {
                val nd = Ndef.get(tag)
                if (nd != null) {
                    nd.connect()
                    try {
                        when {
                            !nd.isWritable -> r.put("error", "Esta etiqueta está bloqueada y no se puede escribir.")
                            nd.maxSize < msg.byteArrayLength -> r.put("error", "No cabe: la etiqueta guarda ${nd.maxSize} bytes y esto ocupa ${msg.byteArrayLength}.")
                            else -> { nd.writeNdefMessage(msg); r.put("ok", true) }
                        }
                    } finally { try { nd.close() } catch (e: Exception) {} }
                } else {
                    val fm = NdefFormatable.get(tag)
                    if (fm != null) { fm.connect(); try { fm.format(msg); r.put("ok", true) } finally { try { fm.close() } catch (e: Exception) {} } }
                    else r.put("error", "Esta tarjeta no admite que se escriba en ella.")
                }
            } catch (e: Exception) { r.put("error", "Se perdió el contacto. Deja el teléfono quieto sobre la etiqueta e inténtalo de nuevo.") }
            if (r.optBoolean("ok")) nfcEscribir = null
            js("window.nativeNfc && nativeNfc('write'," + JSONObject.quote(r.toString()) + ")")
            return
        }
        val o = JSONObject()
        o.put("id", hex(tag.id))
        val tec = tag.techList.map { it.substringAfterLast('.') }
        o.put("tech", JSONArray(tec))
        val tipo = when {
            MifareUltralight.get(tag) != null -> when (MifareUltralight.get(tag).type) { MifareUltralight.TYPE_ULTRALIGHT_C -> "MIFARE Ultralight C"; else -> "NTAG o MIFARE Ultralight" }
            MifareClassic.get(tag) != null -> "MIFARE Classic " + when (MifareClassic.get(tag).size) { MifareClassic.SIZE_1K -> "1K"; MifareClassic.SIZE_4K -> "4K"; else -> "" }
            IsoDep.get(tag) != null -> "Tarjeta con chip (ISO 14443-4)"
            tec.contains("NfcV") -> "Etiqueta ISO 15693"
            tec.contains("NfcF") -> "FeliCa"
            else -> "Etiqueta NFC"
        }
        o.put("tipo", tipo); o.put("chip", IsoDep.get(tag) != null)
        val regs = JSONArray()
        try {
            val nd = Ndef.get(tag)
            if (nd != null) {
                o.put("ndef", true)
                nd.connect()
                try {
                    o.put("max", nd.maxSize); o.put("writable", nd.isWritable)
                    val m = nd.ndefMessage ?: nd.cachedNdefMessage
                    if (m != null) { o.put("used", m.byteArrayLength); for (rec in m.records) regs.put(registro(rec)) }
                } finally { try { nd.close() } catch (e: Exception) {} }
            } else o.put("ndef", false)
        } catch (e: Exception) { o.put("readError", true) }
        o.put("records", regs)
        js("window.nativeNfc && nativeNfc('read'," + JSONObject.quote(o.toString()) + ")")
    }

    private fun registro(r: NdefRecord): JSONObject {
        val o = JSONObject()
        val tipo = String(r.type, Charsets.US_ASCII)
        try {
            when {
                r.tnf == NdefRecord.TNF_WELL_KNOWN && r.type.contentEquals(NdefRecord.RTD_URI) -> { o.put("kind", "url"); o.put("value", r.toUri()?.toString() ?: "") }
                r.tnf == NdefRecord.TNF_WELL_KNOWN && r.type.contentEquals(NdefRecord.RTD_TEXT) -> {
                    val p = r.payload; val st = p[0].toInt(); val ln = st and 0x3F
                    val cs = if (st and 0x80 != 0) Charsets.UTF_16 else Charsets.UTF_8
                    o.put("kind", "text"); o.put("value", String(p, 1 + ln, p.size - 1 - ln, cs)); o.put("lang", String(p, 1, ln, Charsets.US_ASCII))
                }
                r.tnf == NdefRecord.TNF_ABSOLUTE_URI -> { o.put("kind", "url"); o.put("value", String(r.type, Charsets.UTF_8)) }
                r.tnf == NdefRecord.TNF_MIME_MEDIA && tipo.equals("application/vnd.wfa.wsc", true) -> { o.put("kind", "wifi"); wifiLeer(r.payload, o) }
                r.tnf == NdefRecord.TNF_MIME_MEDIA && (tipo.contains("vcard", true)) -> { o.put("kind", "vcard"); o.put("value", String(r.payload, Charsets.UTF_8)) }
                r.tnf == NdefRecord.TNF_MIME_MEDIA && tipo.startsWith("text/") -> { o.put("kind", "text"); o.put("value", String(r.payload, Charsets.UTF_8)) }
                r.tnf == NdefRecord.TNF_EXTERNAL_TYPE && tipo == "android.com:pkg" -> { o.put("kind", "app"); o.put("value", String(r.payload, Charsets.UTF_8)) }
                else -> { o.put("kind", "other"); o.put("value", tipo); o.put("size", r.payload.size) }
            }
        } catch (e: Exception) { o.put("kind", "other"); o.put("value", tipo) }
        return o
    }

    /* Wi-Fi Simple Config: tipo(2) largo(2) valor */
    private fun wifiLeer(p: ByteArray, o: JSONObject) {
        fun recorrer(b: ByteArray, ini: Int, fin: Int) {
            var i = ini
            while (i + 4 <= fin) {
                val t = ((b[i].toInt() and 0xFF) shl 8) or (b[i + 1].toInt() and 0xFF)
                val n = ((b[i + 2].toInt() and 0xFF) shl 8) or (b[i + 3].toInt() and 0xFF)
                val v = i + 4; if (v + n > fin) break
                when (t) {
                    0x100E -> recorrer(b, v, v + n)
                    0x1045 -> o.put("ssid", String(b, v, n, Charsets.UTF_8))
                    0x1027 -> o.put("pass", String(b, v, n, Charsets.UTF_8))
                    0x1003 -> o.put("auth", ((b[v].toInt() and 0xFF) shl 8) or (b[v + 1].toInt() and 0xFF))
                }
                i = v + n
            }
        }
        recorrer(p, 0, p.size)
    }

    private fun wifiRegistro(ssid: String, clave: String): NdefRecord {
        val out = java.io.ByteArrayOutputStream()
        fun tlv(t: Int, v: ByteArray) { out.write(t shr 8); out.write(t and 0xFF); out.write(v.size shr 8); out.write(v.size and 0xFF); out.write(v) }
        val abierta = clave.isEmpty()
        val cred = java.io.ByteArrayOutputStream()
        fun ctlv(t: Int, v: ByteArray) { cred.write(t shr 8); cred.write(t and 0xFF); cred.write(v.size shr 8); cred.write(v.size and 0xFF); cred.write(v) }
        ctlv(0x1026, byteArrayOf(1))
        ctlv(0x1045, ssid.toByteArray(Charsets.UTF_8))
        ctlv(0x1003, if (abierta) byteArrayOf(0, 1) else byteArrayOf(0, 0x20))
        ctlv(0x100F, if (abierta) byteArrayOf(0, 1) else byteArrayOf(0, 8))
        ctlv(0x1027, clave.toByteArray(Charsets.UTF_8))
        ctlv(0x1020, byteArrayOf(-1, -1, -1, -1, -1, -1))
        tlv(0x100E, cred.toByteArray())
        return NdefRecord.createMime("application/vnd.wfa.wsc", out.toByteArray())
    }

    override fun onResume() {
        super.onResume()
        if (sensorTipo.isNotEmpty()) iniciarSensor(sensorTipo)
        if (nfcActivo) iniciarNfc()
        // Volvió de dar permiso para instalar apps: sigue con la actualización
        val f = apkPendiente
        if (f != null && packageManager.canRequestPackageInstalls()) { apkPendiente = null; instalarApk(f) }
    }

    private fun js(codigo: String) = runOnUiThread { web.evaluateJavascript(codigo, null) }

    /* ---------------- actualizaciones ---------------- */

    private fun archivoActualizacion() = File(cacheDir, "actualizacion.apk")

    /**
     * Instala con PackageInstaller. En Android 12 o más nuevo, una vez que la app se actualizó a sí misma
     * la primera vez, las siguientes actualizaciones se instalan sin preguntar.
     */
    private fun instalarApk(f: File) {
        if (!packageManager.canRequestPackageInstalls()) {
            apkPendiente = f
            Toast.makeText(this, "Permite instalar apps de esta fuente y vuelve atrás", Toast.LENGTH_LONG).show()
            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
            return
        }
        try {
            val pi = packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
            params.setAppPackageName(packageName)
            if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            val id = pi.createSession(params)
            pi.openSession(id).use { sesion ->
                f.inputStream().use { entrada ->
                    sesion.openWrite("torogoz.apk", 0, f.length()).use { salida ->
                        entrada.copyTo(salida)
                        sesion.fsync(salida)
                    }
                }
                val aviso = PendingIntent.getBroadcast(
                    this, id, Intent(this, Instalacion::class.java),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                )
                sesion.commit(aviso.intentSender)
            }
        } catch (e: Exception) {
            // Si PackageInstaller falla, se usa el instalador de siempre
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", f)
            startActivity(
                Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onDestroy() {
        web.destroy()
        hilo.shutdown(); hiloTr.shutdown(); voz?.shutdown()
        super.onDestroy()
    }

    /* ---------------- OCR y códigos (ML Kit, en el teléfono) ---------------- */

    private fun tipoCodigo(f: Int): String = when (f) {
        Barcode.FORMAT_QR_CODE -> "QR"
        Barcode.FORMAT_DATA_MATRIX -> "Data Matrix"
        Barcode.FORMAT_PDF417 -> "PDF417"
        Barcode.FORMAT_AZTEC -> "Aztec"
        Barcode.FORMAT_EAN_13 -> "EAN-13"
        Barcode.FORMAT_EAN_8 -> "EAN-8"
        Barcode.FORMAT_UPC_A -> "UPC-A"
        Barcode.FORMAT_UPC_E -> "UPC-E"
        Barcode.FORMAT_CODE_128 -> "Code 128"
        Barcode.FORMAT_CODE_39 -> "Code 39"
        Barcode.FORMAT_CODE_93 -> "Code 93"
        Barcode.FORMAT_ITF -> "ITF"
        Barcode.FORMAT_CODABAR -> "Codabar"
        else -> "Código"
    }

    /** Lee texto (con posiciones, para el PDF buscable) y códigos de una imagen. */
    private fun analizarImagen(bytes: ByteArray, conTexto: Boolean, preciso: Boolean = false): JSONObject {
        val bmp: Bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            ?: throw IllegalArgumentException("imagen no válida")
        val w = bmp.width.toDouble(); val h = bmp.height.toDouble()
        val img = InputImage.fromBitmap(bmp, 0)
        val res = JSONObject()
        if (conTexto && preciso) {
            val lineas = JSONArray(); val palabras = JSONArray()
            res.put("text", leerPreciso(bmp, lineas, palabras)); res.put("lines", lineas); res.put("words", palabras); res.put("engine", "preciso")
        } else if (conTexto) {
            val t = Tasks.await(lectorTexto.process(img))
            val lineas = JSONArray()
            val palabras = JSONArray()
            for (b in t.textBlocks) for (l in b.lines) {
                val r = l.boundingBox ?: continue
                lineas.put(JSONArray().put(l.text).put(r.left / w).put(r.top / h).put(r.width() / w).put(r.height() / h))
                // palabras con su posición: sirven para separar columnas de tablas
                for (e in l.elements) { val q = e.boundingBox ?: continue; palabras.put(JSONArray().put(e.text).put(q.left / w).put(q.top / h).put(q.width() / w).put(q.height() / h)) }
            }
            res.put("text", t.text)
            res.put("lines", lineas)
            res.put("words", palabras)
        }
        val codigos = JSONArray()
        for (c in Tasks.await(lectorCodigos.process(img))) {
            val v = c.rawValue ?: continue
            val o = JSONObject().put("type", tipoCodigo(c.format)).put("value", v).put("url", c.url?.url ?: "")
            c.boundingBox?.let { r -> o.put("box", JSONArray().put(r.left / w).put(r.top / h).put(r.width() / w).put(r.height() / h)) }
            codigos.put(o)
        }
        res.put("codes", codigos)
        bmp.recycle()
        return res
    }

    /** Recibe el PDF desde la página en trozos base64 y ofrece guardarlo o compartirlo. */
    inner class Bridge {
        private var out: FileOutputStream? = null
        private var file: File? = null
        private val files = mutableListOf<File>()

        @JavascriptInterface
        fun begin(name: String) {
            out?.close()
            File(cacheDir, "exports").apply { mkdirs() }.listFiles()?.forEach { it.delete() }
            files.clear()
            add(name)
        }

        /** Empieza otro archivo de la misma exportación (por ejemplo, varias imágenes JPG). */
        @JavascriptInterface
        fun add(name: String) {
            out?.close()
            val safe = name.replace(Regex("[\\\\/:*?\"<>|]"), "-").trim().ifEmpty { "documento.pdf" }
            val dir = File(cacheDir, "exports").apply { mkdirs() }
            file = File(dir, safe)
            files.add(file!!)
            out = FileOutputStream(file!!)
        }

        @JavascriptInterface
        fun append(b64: String) {
            out?.write(Base64.decode(b64, Base64.DEFAULT))
        }

        /** OCR + códigos de una página. Responde con window.nativeOcr(id, json) o window.nativeOcrError(id, msg). */
        @JavascriptInterface fun ocr(id: String, b64: String) = scan(id, b64, true)

        /** Igual que ocr, pero con el lector preciso (PP-OCRv6), si ya está descargado */
        @JavascriptInterface fun ocrFine(id: String, b64: String) = scan(id, b64, true, true)

        /** Qué hay en la foto: [[español, inglés], …] */
        @JavascriptInterface fun labels(id: String, b64: String) {
            hilo.execute {
                try {
                    val by = Base64.decode(b64, Base64.DEFAULT)
                    val bmp = BitmapFactory.decodeByteArray(by, 0, by.size) ?: throw IllegalArgumentException("imagen no válida")
                    val r = etiquetar(InputImage.fromBitmap(bmp, 0)); bmp.recycle()
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(r.toString())})")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Solo códigos (QR, barras). Responde igual que ocr. */
        @JavascriptInterface fun codes(id: String, b64: String) = scan(id, b64, false)

        private fun scan(id: String, b64: String, conTexto: Boolean, preciso: Boolean = false) {
            hilo.execute {
                try {
                    val json = analizarImagen(Base64.decode(b64, Base64.DEFAULT), conTexto, preciso)
                    js("window.nativeOcr && window.nativeOcr(${JSONObject.quote(id)}, ${json})")
                } catch (e: Exception) {
                    js("window.nativeOcrError && window.nativeOcrError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** ¿Hay huella o rostro configurado en el teléfono? */
        @JavascriptInterface fun canBio(): Boolean = Build.VERSION.SDK_INT >= 28 &&
            BiometricManager.from(this@MainActivity).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK) == BiometricManager.BIOMETRIC_SUCCESS

        /** Pide la huella; responde con window.nativeBio(true|false). */
        @JavascriptInterface fun bio() = runOnUiThread {
            val prompt = BiometricPrompt(this@MainActivity, ContextCompat.getMainExecutor(this@MainActivity),
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(r: BiometricPrompt.AuthenticationResult) { js("window.nativeBio && window.nativeBio(true)") }
                    override fun onAuthenticationError(code: Int, msg: CharSequence) { js("window.nativeBio && window.nativeBio(false)") }
                })
            prompt.authenticate(BiometricPrompt.PromptInfo.Builder()
                .setTitle("Desbloquear Documenta")
                .setNegativeButtonText("Usar PIN")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK)
                .build())
        }

        /** Con el bloqueo activo, el contenido no se ve en apps recientes ni en capturas. */
        @JavascriptInterface fun setSecure(on: Boolean) = runOnUiThread {
            if (on) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }

        /** Recorta a la persona u objeto principal: responde window.nativeSeg(id, pngBase64 de la máscara). */
        @JavascriptInterface fun bootShift(): Float = centroDp

        @JavascriptInterface fun googleScan() {
            runOnUiThread {
                val op = com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions.Builder()
                    .setGalleryImportAllowed(true).setPageLimit(40)
                    .setResultFormats(com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions.RESULT_FORMAT_JPEG)
                    .setScannerMode(com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions.SCANNER_MODE_BASE)
                    .build()
                com.google.mlkit.vision.documentscanner.GmsDocumentScanning.getClient(op).getStartScanIntent(this@MainActivity)
                    .addOnSuccessListener { s -> escanerGoogle.launch(androidx.activity.result.IntentSenderRequest.Builder(s).build()) }
                    .addOnFailureListener { e -> js("window.nativeGScan && window.nativeGScan(${JSONObject.quote(e.message ?: "error")})") }
            }
        }

        @JavascriptInterface fun segment(id: String, b64: String) {
            hilo.execute {
                try {
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IllegalArgumentException("imagen no válida")
                    // una sola máscara para todo (como en la 1.12). Separar cada objeto hacía que ML Kit
                    // cerrara la app en algunos teléfonos.
                    val ss = com.google.mlkit.vision.segmentation.subject.SubjectSegmentation.getClient(
                        com.google.mlkit.vision.segmentation.subject.SubjectSegmenterOptions.Builder().enableForegroundConfidenceMask().build())
                    val r = Tasks.await(ss.process(InputImage.fromBitmap(bmp, 0)))
                    val buf = r.foregroundConfidenceMask ?: throw IllegalStateException("no se encontró a nadie en la foto")
                    // máscara de confianza → PNG en el canal alfa
                    fun png(fb: java.nio.FloatBuffer, w: Int, h: Int): String {
                        fb.rewind()
                        val px = IntArray(w * h)
                        for (i in px.indices) { val a = (fb.get() * 255f).toInt().coerceIn(0, 255); px[i] = (a shl 24) or 0xFFFFFF }
                        val m = Bitmap.createBitmap(px, w, h, Bitmap.Config.ARGB_8888)
                        val o = java.io.ByteArrayOutputStream(); m.compress(Bitmap.CompressFormat.PNG, 100, o); m.recycle()
                        return Base64.encodeToString(o.toByteArray(), Base64.NO_WRAP)
                    }
                    val res = JSONObject().put("w", bmp.width).put("h", bmp.height).put("fg", png(buf, bmp.width, bmp.height))
                    // modelo de personas (incluido en la app): sirve para cortar adornos y piso pegados a la gente
                    try {
                        val sf = com.google.mlkit.vision.segmentation.Segmentation.getClient(
                            com.google.mlkit.vision.segmentation.selfie.SelfieSegmenterOptions.Builder()
                                .setDetectorMode(com.google.mlkit.vision.segmentation.selfie.SelfieSegmenterOptions.SINGLE_IMAGE_MODE).build())
                        val pm = Tasks.await(sf.process(InputImage.fromBitmap(bmp, 0)))
                        val pb = pm.buffer; pb.rewind()
                        res.put("person", png(pb.asFloatBuffer(), pm.width, pm.height)).put("pw", pm.width).put("ph", pm.height)
                        sf.close()
                    } catch (e: Throwable) { }
                    val lista = org.json.JSONArray()
                    res.put("subjects", lista)
                    bmp.recycle(); ss.close()
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(res.toString())})")
                } catch (e: Throwable) {   // también falta de memoria: se avisa en vez de cerrar la app
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** ¿Este teléfono puede usar realidad aumentada? "si", "no" o "?" (todavía revisando). */
        /** Sensores: compass, light → "si" o "no" */
        @JavascriptInterface fun hasSensor(tipo: String): String {
            val sm = sensores()
            val hay = when (tipo) {
                "compass" -> sm.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD) != null && sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) != null
                "light" -> sm.getDefaultSensor(Sensor.TYPE_LIGHT) != null
                else -> false
            }
            return if (hay) "si" else "no"
        }
        @JavascriptInterface fun sensorStart(tipo: String) = runOnUiThread { iniciarSensor(tipo) }
        @JavascriptInterface fun sensorStop() = runOnUiThread { sensorTipo = ""; sensorEsc?.let { sensores().unregisterListener(it) }; sensorEsc = null }

        /** NFC: "no" (no tiene), "off" (apagado) u "on" */
        @JavascriptInterface fun nfcState(): String { val a = NfcAdapter.getDefaultAdapter(this@MainActivity) ?: return "no"; return if (a.isEnabled) "on" else "off" }
        @JavascriptInterface fun nfcSettings() = runOnUiThread { try { startActivity(Intent(Settings.ACTION_NFC_SETTINGS)) } catch (e: Exception) { startActivity(Intent(Settings.ACTION_WIRELESS_SETTINGS)) } }
        @JavascriptInterface fun nfcStart() = runOnUiThread { nfcActivo = true; iniciarNfc() }
        @JavascriptInterface fun nfcStop() = runOnUiThread { nfcActivo = false; nfcEscribir = null; try { NfcAdapter.getDefaultAdapter(this@MainActivity)?.disableReaderMode(this@MainActivity) } catch (e: Exception) {} }
        /** Prepara lo que se escribirá en la próxima etiqueta que se acerque */
        @JavascriptInterface fun nfcWrite(tipo: String, a: String, b: String): String = try {
            val rec = when (tipo) {
                "url" -> NdefRecord.createUri(if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:").containsMatchIn(a)) a else "https://$a")
                "text" -> NdefRecord.createTextRecord("es", a)
                "phone" -> NdefRecord.createUri("tel:" + a.replace(Regex("[^0-9+]"), ""))
                "email" -> NdefRecord.createUri("mailto:$a")
                "wifi" -> wifiRegistro(a, b)
                "vcard" -> NdefRecord.createMime("text/vcard", a.toByteArray(Charsets.UTF_8))
                else -> null
            }
            if (rec == null) "error" else { nfcEscribir = NdefMessage(rec); "${nfcEscribir!!.byteArrayLength}" }
        } catch (e: Exception) { "error" }
        @JavascriptInterface fun nfcCancelWrite() { nfcEscribir = null }

        @JavascriptInterface fun arSupported(): String = try {
            val a = com.google.ar.core.ArCoreApk.getInstance().checkAvailability(this@MainActivity)
            when { a.isTransient -> "?"; a.isSupported -> "si"; else -> "no" }
        } catch (e: Throwable) { "no" }

        /** Abre la pantalla de medir con realidad aumentada (ARCore). */
        @JavascriptInterface fun arMeasure() = runOnUiThread {
            val disp = try { com.google.ar.core.ArCoreApk.getInstance().checkAvailability(this@MainActivity) } catch (e: Throwable) { null }
            if (disp == null || disp == com.google.ar.core.ArCoreApk.Availability.UNSUPPORTED_DEVICE_NOT_CAPABLE) {
                js("window.nativeArResult && window.nativeArResult('Tu teléfono no es compatible con realidad aumentada. Usa «Medir en una foto».')")
            } else startActivity(Intent(this@MainActivity, ArMedirActivity::class.java))
        }

        /** Caras en la foto: JSON [[x, y, w, h], …] de 0 a 1. */
        @JavascriptInterface fun faces(id: String, b64: String) {
            hilo.execute {
                try {
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IllegalArgumentException("imagen no válida")
                    val det = com.google.mlkit.vision.face.FaceDetection.getClient(
                        com.google.mlkit.vision.face.FaceDetectorOptions.Builder()
                            .setPerformanceMode(com.google.mlkit.vision.face.FaceDetectorOptions.PERFORMANCE_MODE_ACCURATE)
                            .setMinFaceSize(0.04f).build())
                    val fs = Tasks.await(det.process(InputImage.fromBitmap(bmp, 0)))
                    val arr = org.json.JSONArray()
                    for (f in fs) { val b = f.boundingBox
                        arr.put(org.json.JSONArray().put(b.left.toDouble() / bmp.width).put(b.top.toDouble() / bmp.height).put(b.width().toDouble() / bmp.width).put(b.height().toDouble() / bmp.height)) }
                    det.close(); bmp.recycle()
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(arr.toString())})")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** ¿Está el modelo para alisar hojas onduladas (UVDoc)? */
        /** La función existe siempre; el modelo puede faltar por descargar (ver modelState) */
        @JavascriptInterface fun hasUnwarp(): String = "si"

        /* ---- Modelos descargables ---- */
        /** "ok", "old" (versión vieja), "none" (sin descargar) o "?" */
        @JavascriptInterface fun modelState(k: String): String {
            val g = grupos[k] ?: return modelos.estado(k)
            val e = g.map { modelos.estado(it) }
            return if (e.all { it == "ok" }) "ok" else if (e.any { it == "old" }) "old" else "none"
        }
        @JavascriptInterface fun modelBytes(k: String): String = (grupos[k] ?: listOf(k)).sumOf { modelos.ocupado(it) }.toString()
        @JavascriptInterface fun modelDelete(k: String) {
            grupos[k]?.let { g -> if (k == "texto") synchronized(this@MainActivity) { try { lectorFino?.close() } catch (e: Exception) {}; lectorFino = null } else hiloModelos.execute { cerrarSam() }; g.forEach { modelos.borrar(it) }; return }
            if (k == "docori") hiloModelos.execute { try { oriSes?.close() } catch (e: Exception) {}; oriSes = null }
            if (k == "uvdoc") { try { uvSes?.close() } catch (e: Exception) {}; uvSes = null }
            if (k == "docaligner") hiloModelos.execute { try { daSes?.close() } catch (e: Exception) {}; daSes = null }
            if (k == birKey) { try { birSes?.close() } catch (e: Exception) {}; birSes = null; birKey = "" }
            modelos.borrar(k)
        }

        /** BiRefNet lite (MIT): máscara del objeto principal a 768×768, como PNG blanco con el alfa = máscara */
        /** Un solo modelo grande cargado a la vez (fondo o borrador), para no agotar la memoria */
        private fun sesGrande(env: ai.onnxruntime.OrtEnvironment, clave: String): ai.onnxruntime.OrtSession {
            val ruta = modelos.ruta(clave) ?: throw IllegalStateException("Falta descargar el modelo")
            if (birKey != clave) { try { birSes?.close() } catch (e: Exception) {}; birSes = null; birKey = "" }
            return birSes ?: env.createSession(ruta, ai.onnxruntime.OrtSession.SessionOptions().apply {
                setIntraOpNumThreads(4)   // los 4 núcleos rápidos
                setMemoryPatternOptimization(false)
            }).also { birSes = it; birKey = clave }
        }

        /** Colorear (DDColor, Apache 2.0). Llega el gris de 512×512 como float32 [3,512,512] RGB 0..1 en base64;
            devuelve los canales a y b de Lab, float32 [2,512,512] en base64 (la app los junta con la luz original). */
        @JavascriptInterface fun colorize(id: String, b64: String) {
            hiloModelos.execute {
                try {
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val ses = sesGrande(env, "ddcolor")
                    val by = Base64.decode(b64, Base64.DEFAULT); val n = 3 * 512 * 512
                    if (by.size != n * 4) throw IllegalArgumentException("tamaño no válido")
                    val fb = java.nio.ByteBuffer.wrap(by).order(java.nio.ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
                    val out = ai.onnxruntime.OnnxTensor.createTensor(env, fb, longArrayOf(1, 3, 512, 512)).use { t ->
                        ses.run(mapOf(ses.inputNames.first() to t)).use { r ->
                            val o = (r[0] as ai.onnxruntime.OnnxTensor).floatBuffer
                            val bb = java.nio.ByteBuffer.allocate(o.remaining() * 4).order(java.nio.ByteOrder.LITTLE_ENDIAN); bb.asFloatBuffer().put(o); bb.array()
                        }
                    }
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(Base64.encodeToString(out, Base64.NO_WRAP))})")
                } catch (e: OutOfMemoryError) {
                    try { birSes?.close() } catch (x: Exception) {}; birSes = null; birKey = ""
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'memoria')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Borrador mágico con IA. Llegan la zona (cuadrada) y la máscara (blanco = borrar), ambas de 512 px.
            migan: MI-GAN (MIT), rápido. lama: LaMa (Apache 2.0), mejor en zonas grandes. Devuelve PNG de 512. */
        @JavascriptInterface fun inpaint(id: String, imgB64: String, maskB64: String, key: String) {
            hiloModelos.execute {
                try {
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val clave = if (key == "lama") "lama" else "migan"
                    val ses = sesGrande(env, clave)
                    val R = 512; val n = R * R
                    fun dec(b: String): IntArray {
                        val by = Base64.decode(b, Base64.DEFAULT)
                        val s = BitmapFactory.decodeByteArray(by, 0, by.size) ?: throw IllegalArgumentException("imagen no válida")
                        val bm = if (s.width == R && s.height == R) s else Bitmap.createScaledBitmap(s, R, R, true).also { s.recycle() }
                        val px = IntArray(n); bm.getPixels(px, 0, R, 0, 0, R, R); bm.recycle(); return px
                    }
                    val px = dec(imgB64); val mk = dec(maskB64)
                    val res = IntArray(n)
                    if (clave == "lama") {
                        val fi = java.nio.FloatBuffer.allocate(3 * n); val fm = java.nio.FloatBuffer.allocate(n)
                        for (i in 0 until n) {
                            val c = px[i]
                            fi.put(i, ((c shr 16) and 255) / 255f); fi.put(n + i, ((c shr 8) and 255) / 255f); fi.put(2 * n + i, (c and 255) / 255f)
                            fm.put(i, if (((mk[i] shr 8) and 255) > 127) 1f else 0f)
                        }
                        ai.onnxruntime.OnnxTensor.createTensor(env, fi, longArrayOf(1, 3, 512, 512)).use { ti ->
                            ai.onnxruntime.OnnxTensor.createTensor(env, fm, longArrayOf(1, 1, 512, 512)).use { tm ->
                                ses.run(mapOf("image" to ti, "mask" to tm)).use { r ->
                                    val o = (r[0] as ai.onnxruntime.OnnxTensor).floatBuffer
                                    for (i in 0 until n) {
                                        val cr = o.get(i).toInt().coerceIn(0, 255); val cg = o.get(n + i).toInt().coerceIn(0, 255); val cb = o.get(2 * n + i).toInt().coerceIn(0, 255)
                                        res[i] = (255 shl 24) or (cr shl 16) or (cg shl 8) or cb
                                    }
                                }
                            }
                        }
                    } else {
                        val bi = java.nio.ByteBuffer.allocateDirect(3 * n); val bmk = java.nio.ByteBuffer.allocateDirect(n)
                        for (i in 0 until n) {
                            val c = px[i]
                            bi.put(i, ((c shr 16) and 255).toByte()); bi.put(n + i, ((c shr 8) and 255).toByte()); bi.put(2 * n + i, (c and 255).toByte())
                            bmk.put(i, if (((mk[i] shr 8) and 255) > 127) 0 else 255.toByte())   // MI-GAN: 0 = rellenar
                        }
                        ai.onnxruntime.OnnxTensor.createTensor(env, bi, longArrayOf(1, 3, 512, 512), ai.onnxruntime.OnnxJavaType.UINT8).use { ti ->
                            ai.onnxruntime.OnnxTensor.createTensor(env, bmk, longArrayOf(1, 1, 512, 512), ai.onnxruntime.OnnxJavaType.UINT8).use { tm ->
                                ses.run(mapOf("image" to ti, "mask" to tm)).use { r ->
                                    val o = (r[0] as ai.onnxruntime.OnnxTensor).byteBuffer
                                    for (i in 0 until n) {
                                        val cr = o.get(i).toInt() and 255; val cg = o.get(n + i).toInt() and 255; val cb = o.get(2 * n + i).toInt() and 255
                                        res[i] = (255 shl 24) or (cr shl 16) or (cg shl 8) or cb
                                    }
                                }
                            }
                        }
                    }
                    val bm = Bitmap.createBitmap(res, R, R, Bitmap.Config.ARGB_8888)
                    val os = java.io.ByteArrayOutputStream(); bm.compress(Bitmap.CompressFormat.PNG, 100, os); bm.recycle()
                    val out = Base64.encodeToString(os.toByteArray(), Base64.NO_WRAP)
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(out)})")
                } catch (e: OutOfMemoryError) {
                    try { birSes?.close() } catch (x: Exception) {}; birSes = null; birKey = ""
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'memoria')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** SAM 2.1 (Apache 2.0), paso 1: analiza la foto una vez (se guarda para los toques). key identifica la foto. */
        @JavascriptInterface fun samEmbed(id: String, key: String, b64: String) {
            hiloModelos.execute {
                try {
                    if (key == samKey && samEmb.isNotEmpty()) { js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, 'ok')"); return@execute }
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val enc = samEnc ?: env.createSession(modelos.ruta("sam2enc") ?: throw IllegalStateException("Falta descargar el modelo"),
                        ai.onnxruntime.OrtSession.SessionOptions().apply { setIntraOpNumThreads(4) }).also { samEnc = it }
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    val src = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IllegalArgumentException("imagen no válida")
                    val R = 1024; val n = R * R
                    val bmp = Bitmap.createScaledBitmap(src, R, R, true); if (bmp !== src) src.recycle()
                    val px = IntArray(n); bmp.getPixels(px, 0, R, 0, 0, R, R); bmp.recycle()
                    val fb = java.nio.FloatBuffer.allocate(3 * n)
                    val mean = floatArrayOf(0.485f, 0.456f, 0.406f); val sd = floatArrayOf(0.229f, 0.224f, 0.225f)
                    for (i in 0 until n) {
                        val c = px[i]
                        fb.put(i, (((c shr 16) and 255) / 255f - mean[0]) / sd[0]); fb.put(n + i, (((c shr 8) and 255) / 255f - mean[1]) / sd[1]); fb.put(2 * n + i, ((c and 255) / 255f - mean[2]) / sd[2])
                    }
                    val out = ArrayList<Pair<java.nio.FloatBuffer, LongArray>>()
                    ai.onnxruntime.OnnxTensor.createTensor(env, fb, longArrayOf(1, 3, 1024, 1024)).use { t ->
                        enc.run(mapOf("pixel_values" to t)).use { r ->
                            for (j in 0 until 3) {
                                val o = r[j] as ai.onnxruntime.OnnxTensor; val s = o.info.shape; val b = o.floatBuffer
                                val copia = java.nio.FloatBuffer.allocate(b.remaining()); copia.put(b); copia.rewind(); out.add(copia to s)
                            }
                        }
                    }
                    samEmb = out; samKey = key
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, 'ok')")
                } catch (e: OutOfMemoryError) {
                    cerrarSam(); js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'memoria')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }
        /** SAM 2.1, paso 2: máscara del objeto tocado. pts = "x,y,etiqueta;…" (0..1; etiqueta 1 incluir, 0 excluir).
            Devuelve PNG de 256×256 (blanco con el alfa = máscara), para la foto estirada al cuadrado. */
        @JavascriptInterface fun samMask(id: String, key: String, pts: String) {
            hiloModelos.execute {
                try {
                    if (key != samKey || samEmb.size != 3) throw IllegalStateException("Hay que analizar la foto otra vez")
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val dec = samDec ?: env.createSession(modelos.ruta("sam2dec") ?: throw IllegalStateException("Falta descargar el modelo"),
                        ai.onnxruntime.OrtSession.SessionOptions().apply { setIntraOpNumThreads(2) }).also { samDec = it }
                    val P = pts.split(';').filter { it.isNotBlank() }.map { it.split(',') }
                    val np = P.size; if (np == 0) throw IllegalArgumentException("sin puntos")
                    val pf = java.nio.FloatBuffer.allocate(2 * np); val lb = java.nio.LongBuffer.allocate(np)
                    P.forEachIndexed { i, q -> pf.put(2 * i, q[0].toFloat() * 1024f); pf.put(2 * i + 1, q[1].toFloat() * 1024f); lb.put(i, q[2].toLong()) }
                    val names = listOf("image_embeddings.0", "image_embeddings.1", "image_embeddings.2")
                    val ts = samEmb.map { (b, s) -> b.rewind(); ai.onnxruntime.OnnxTensor.createTensor(env, b, s) }
                    var out = ""
                    try {
                        ai.onnxruntime.OnnxTensor.createTensor(env, pf, longArrayOf(1, 1, np.toLong(), 2)).use { tp ->
                        ai.onnxruntime.OnnxTensor.createTensor(env, lb, longArrayOf(1, 1, np.toLong())).use { tl ->
                        ai.onnxruntime.OnnxTensor.createTensor(env, java.nio.FloatBuffer.allocate(0), longArrayOf(1, 0, 4)).use { tb ->
                            val inp = HashMap<String, ai.onnxruntime.OnnxTensor>(); inp["input_points"] = tp; inp["input_labels"] = tl; inp["input_boxes"] = tb
                            names.forEachIndexed { i, nm -> inp[nm] = ts[i] }
                            dec.run(inp).use { r ->
                                val sc = (r[0] as ai.onnxruntime.OnnxTensor).floatBuffer
                                val mt = r[1] as ai.onnxruntime.OnnxTensor; val sh = mt.info.shape; val mb = mt.floatBuffer
                                val hh = sh[3].toInt(); val ww = sh[4].toInt(); val per = hh * ww
                                val nm = sh[2].toInt()
                                // el objeto entero: la máscara más grande entre las de puntaje cercano al mejor
                                var best = -1e9f; for (j in 0 until nm) best = maxOf(best, sc.get(j))
                                var pick = 0; var area = -1
                                for (j in 0 until nm) {
                                    if (sc.get(j) < best - 0.1f) continue
                                    var a = 0; for (i in 0 until per) if (mb.get(j * per + i) > 0f) a++
                                    if (a > area) { area = a; pick = j }
                                }
                                val px = IntArray(per)
                                for (i in 0 until per) {
                                    val v = mb.get(pick * per + i)
                                    val a = (255.0 / (1.0 + Math.exp(-v.toDouble() * 2.0))).toInt().coerceIn(0, 255)
                                    px[i] = (a shl 24) or 0xFFFFFF
                                }
                                val bm = Bitmap.createBitmap(px, ww, hh, Bitmap.Config.ARGB_8888)
                                val os = java.io.ByteArrayOutputStream(); bm.compress(Bitmap.CompressFormat.PNG, 100, os); bm.recycle()
                                out = Base64.encodeToString(os.toByteArray(), Base64.NO_WRAP)
                            }
                        } } }
                    } finally { ts.forEach { it.close() } }
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(out)})")
                } catch (e: OutOfMemoryError) {
                    cerrarSam(); js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'memoria')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Mejorar o ampliar una foto con IA, por bloques. key: esrgan (Real-ESRGAN, BSD-3) o swin2sr (Apache 2.0).
            Ambos amplían ×4; "escala" (1, 2 o 4) es el tamaño final respecto de la foto recibida.
            Avisa el avance con window.nativeSRp(id, hechos, total) y devuelve JPEG en base64. */
        @JavascriptInterface fun superRes(id: String, b64: String, key: String, escala: Int) {
            hiloModelos.execute {
                try {
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val clave = if (key == "swin2sr") "swin2sr" else "esrgan"
                    val ses = sesGrande(env, clave)
                    val by = Base64.decode(b64, Base64.DEFAULT)
                    val src = BitmapFactory.decodeByteArray(by, 0, by.size) ?: throw IllegalArgumentException("imagen no válida")
                    val W = src.width; val H = src.height; val pin = IntArray(W * H); src.getPixels(pin, 0, W, 0, 0, W, H); src.recycle()
                    val es = if (escala >= 4) 4 else if (escala >= 2) 2 else 1; val OW = W * es; val OH = H * es
                    val pout = IntArray(OW * OH)
                    val T = 128; val PAD = 8; val paso = T - 2 * PAD
                    val total = ((H + paso - 1) / paso) * ((W + paso - 1) / paso); var hechos = 0
                    val nombre = ses.inputNames.first()
                    var y0 = 0
                    while (y0 < H) {
                        var x0 = 0
                        while (x0 < W) {
                            val ya = maxOf(0, y0 - PAD); val xa = maxOf(0, x0 - PAD)
                            val bh = minOf(T, H - ya); val bw = minOf(T, W - xa)
                            // esrgan pide bloques de 128 fijos; swin2sr medidas múltiplos de 16 (se rellena repitiendo la orilla)
                            val th = if (clave == "esrgan") T else ((bh + 15) / 16) * 16
                            val tw = if (clave == "esrgan") T else ((bw + 15) / 16) * 16
                            val n = th * tw; val fb = java.nio.FloatBuffer.allocate(3 * n)
                            for (yy in 0 until th) for (xx in 0 until tw) {
                                val c = pin[(ya + minOf(yy, bh - 1)) * W + xa + minOf(xx, bw - 1)]; val i = yy * tw + xx
                                fb.put(i, ((c shr 16) and 255) / 255f); fb.put(n + i, ((c shr 8) and 255) / 255f); fb.put(2 * n + i, (c and 255) / 255f)
                            }
                            ai.onnxruntime.OnnxTensor.createTensor(env, fb, longArrayOf(1, 3, th.toLong(), tw.toLong())).use { t ->
                                ses.run(mapOf(nombre to t)).use { r ->
                                    val o = (r[0] as ai.onnxruntime.OnnxTensor).floatBuffer
                                    val sh = (r[0] as ai.onnxruntime.OnnxTensor).info.shape; val RH = sh[2].toInt(); val RW = sh[3].toInt(); val rn = RH * RW
                                    // zona útil del bloque (sin el margen de solapamiento), llevada a la escala pedida
                                    val oy = y0 - ya; val ox = x0 - xa; val hh = minOf(paso, H - y0); val ww = minOf(paso, W - x0)
                                    val f = 4 / es
                                    for (yy in 0 until hh * es) for (xx in 0 until ww * es) {
                                        var sr = 0f; var sg = 0f; var sb = 0f
                                        for (dy in 0 until f) for (dx in 0 until f) {
                                            val sy = (oy * 4 + yy * f + dy); val sx = (ox * 4 + xx * f + dx); val si = sy * RW + sx
                                            sr += o.get(si); sg += o.get(rn + si); sb += o.get(2 * rn + si)
                                        }
                                        val q = (f * f).toFloat()
                                        val cr = (sr / q * 255f + .5f).toInt().coerceIn(0, 255); val cg = (sg / q * 255f + .5f).toInt().coerceIn(0, 255); val cb = (sb / q * 255f + .5f).toInt().coerceIn(0, 255)
                                        pout[(y0 * es + yy) * OW + x0 * es + xx] = (255 shl 24) or (cr shl 16) or (cg shl 8) or cb
                                    }
                                }
                            }
                            hechos++
                            if (hechos % 4 == 0 || hechos == total) js("window.nativeSRp && window.nativeSRp(${JSONObject.quote(id)}, $hechos, $total)")
                            x0 += paso
                        }
                        y0 += paso
                    }
                    val bm = Bitmap.createBitmap(pout, OW, OH, Bitmap.Config.ARGB_8888)
                    val os = java.io.ByteArrayOutputStream(); bm.compress(Bitmap.CompressFormat.JPEG, 95, os); bm.recycle()
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(Base64.encodeToString(os.toByteArray(), Base64.NO_WRAP))})")
                } catch (e: OutOfMemoryError) {
                    try { birSes?.close() } catch (x: Exception) {}; birSes = null; birKey = ""
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'memoria')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Esquinas de un documento con DocAligner (Apache 2.0). Llega la foto (se estira a 256×256).
            Devuelve JSON {pts:[x0,y0,…,x3,y3] en 0..1 (arriba-izq., arriba-der., abajo-der., abajo-izq.), conf: mínimo de las 4 esquinas} */
        /** Orientación de una página (PP-LCNet doc_ori): probabilidades de que esté girada 0°, 90°, 180° o 270° (horario) */
        @JavascriptInterface fun docOrient(id: String, b64: String) {
            hiloModelos.execute {
                try {
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val ses = oriSes ?: env.createSession(modelos.ruta("docori") ?: throw IllegalStateException("Falta descargar el modelo"),
                        ai.onnxruntime.OrtSession.SessionOptions().apply { setIntraOpNumThreads(2) }).also { oriSes = it }
                    val by = Base64.decode(b64, Base64.DEFAULT)
                    val s0 = BitmapFactory.decodeByteArray(by, 0, by.size) ?: throw IllegalArgumentException("imagen no válida")
                    // lado corto a 256 y recorte central de 224 (como PaddleX)
                    val k = 256f / minOf(s0.width, s0.height); val sw = maxOf(224, Math.round(s0.width * k)); val sh = maxOf(224, Math.round(s0.height * k))
                    val sc = Bitmap.createScaledBitmap(s0, sw, sh, true); if (sc !== s0) s0.recycle()
                    val R = 224; val n = R * R; val px = IntArray(n); sc.getPixels(px, 0, R, (sw - R) / 2, (sh - R) / 2, R, R); sc.recycle()
                    val fb = java.nio.FloatBuffer.allocate(3 * n)
                    for (i in 0 until n) {
                        val c = px[i]
                        fb.put(i, (((c shr 16) and 255) / 255f - .485f) / .229f); fb.put(n + i, (((c shr 8) and 255) / 255f - .456f) / .224f); fb.put(2 * n + i, ((c and 255) / 255f - .406f) / .225f)
                    }
                    val out = ai.onnxruntime.OnnxTensor.createTensor(env, fb, longArrayOf(1, 3, 224, 224)).use { t ->
                        ses.run(mapOf(ses.inputNames.first() to t)).use { r -> val o = (r[0] as ai.onnxruntime.OnnxTensor).floatBuffer; FloatArray(4) { o.get(it) } }
                    }
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(JSONArray(out.map { it.toDouble() }).toString())})")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        @JavascriptInterface fun docCorners(id: String, b64: String) {
            hiloModelos.execute {
                try {
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val ses = daSes ?: env.createSession(modelos.ruta("docaligner") ?: throw IllegalStateException("Falta descargar el modelo"),
                        ai.onnxruntime.OrtSession.SessionOptions().apply { setIntraOpNumThreads(4) }).also { daSes = it }
                    val by = Base64.decode(b64, Base64.DEFAULT)
                    val s0 = BitmapFactory.decodeByteArray(by, 0, by.size) ?: throw IllegalArgumentException("imagen no válida")
                    val R = 256; val n = R * R
                    val bm = if (s0.width == R && s0.height == R) s0 else Bitmap.createScaledBitmap(s0, R, R, true).also { s0.recycle() }
                    val px = IntArray(n); bm.getPixels(px, 0, R, 0, 0, R, R); bm.recycle()
                    val fb = java.nio.FloatBuffer.allocate(3 * n)
                    for (i in 0 until n) {   // el modelo espera BGR
                        val c = px[i]
                        fb.put(i, (c and 255) / 255f); fb.put(n + i, ((c shr 8) and 255) / 255f); fb.put(2 * n + i, ((c shr 16) and 255) / 255f)
                    }
                    val pts = DoubleArray(8); var conf = 1f; var ok = true
                    ai.onnxruntime.OnnxTensor.createTensor(env, fb, longArrayOf(1, 3, 256, 256)).use { t ->
                        ses.run(mapOf("img" to t)).use { r ->
                            val o = (r[0] as ai.onnxruntime.OnnxTensor).floatBuffer; val G = 128; val g = G * G
                            for (c in 0 until 4) {
                                var mx = 0f; for (i in 0 until g) mx = maxOf(mx, o.get(c * g + i)); conf = minOf(conf, mx)
                                // mancha más grande con valor ≥ 0.3 (vecindad de 8) y su centro
                                val lab = IntArray(g); var best = 0; var bx = 0.0; var byy = 0.0; var et = 0
                                val pila = IntArray(g)
                                for (s in 0 until g) {
                                    if (lab[s] != 0 || o.get(c * g + s) < 0.3f) continue
                                    et++; var top = 0; pila[top++] = s; lab[s] = et; var cnt = 0; var sx = 0.0; var sy = 0.0
                                    while (top > 0) {
                                        val q = pila[--top]; val qx = q % G; val qy = q / G; cnt++; sx += qx; sy += qy
                                        for (dy in -1..1) for (dx in -1..1) {
                                            val nx = qx + dx; val ny = qy + dy; if (nx < 0 || ny < 0 || nx >= G || ny >= G) continue
                                            val nq = ny * G + nx; if (lab[nq] == 0 && o.get(c * g + nq) >= 0.3f) { lab[nq] = et; pila[top++] = nq }
                                        }
                                    }
                                    if (cnt > best) { best = cnt; bx = sx / cnt; byy = sy / cnt }
                                }
                                if (best == 0) { ok = false } else { pts[2 * c] = (bx + 0.5) / G; pts[2 * c + 1] = (byy + 0.5) / G }
                            }
                        }
                    }
                    val res = if (ok) "{\"pts\":[${pts.joinToString(",") { String.format(java.util.Locale.US, "%.5f", it) }}],\"conf\":${String.format(java.util.Locale.US, "%.3f", conf)}}" else "{\"pts\":null,\"conf\":${String.format(java.util.Locale.US, "%.3f", conf)}}"
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(res)})")
                } catch (e: OutOfMemoryError) {
                    try { daSes?.close() } catch (x: Exception) {}; daSes = null
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'memoria')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Descarga una imagen creada con IA (solo del servicio de fondos). Devuelve la imagen en base64. */
        @JavascriptInterface fun fetchImage(id: String, url: String) {
            Thread {
                try {
                    var u = java.net.URL(url)
                    if (u.protocol != "https" || u.host != "image.pollinations.ai") throw IllegalArgumentException("dirección no permitida")
                    var con: java.net.HttpURLConnection? = null; var saltos = 0
                    while (true) {
                        con = u.openConnection() as java.net.HttpURLConnection
                        con.connectTimeout = 20000; con.readTimeout = 150000; con.instanceFollowRedirects = false
                        con.setRequestProperty("User-Agent", "Documenta/1")
                        val code = con.responseCode
                        if (code in 300..399 && saltos < 4) { val n = java.net.URL(u, con.getHeaderField("Location")); con.disconnect(); if (n.protocol != "https") throw IllegalStateException("redirección no segura"); u = n; saltos++; continue }
                        if (code == 429) throw IllegalStateException("espera")
                        if (code != 200) throw IllegalStateException("El servicio respondió $code")
                        break
                    }
                    val tipo = con!!.contentType ?: ""
                    if (!tipo.startsWith("image/")) throw IllegalStateException("El servicio no devolvió una imagen")
                    val out = java.io.ByteArrayOutputStream(); val buf = ByteArray(65536); var tot = 0
                    con.inputStream.use { ins -> while (true) { val n = ins.read(buf); if (n < 0) break; tot += n; if (tot > 15_000_000) throw IllegalStateException("imagen demasiado grande"); out.write(buf, 0, n) } }
                    con.disconnect()
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP))})")
                } catch (e: java.net.UnknownHostException) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'sin internet')")
                } catch (e: java.net.SocketTimeoutException) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'tardó demasiado')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }.start()
        }

        @JavascriptInterface fun birefnetMask(id: String, b64: String, key: String) {
            hiloModelos.execute {
                try {
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val clave = if (key == "birefnet1024") "birefnet1024" else "birefnet"
                    val ses = sesGrande(env, clave)
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    val src = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IllegalArgumentException("imagen no válida")
                    val R = if (clave == "birefnet1024") 1024 else 768
                    val bmp = Bitmap.createScaledBitmap(src, R, R, true); if (bmp !== src) src.recycle()
                    val n = R * R; val px = IntArray(n); bmp.getPixels(px, 0, R, 0, 0, R, R); bmp.recycle()
                    val fb = java.nio.FloatBuffer.allocate(3 * n)
                    val mean = floatArrayOf(0.485f, 0.456f, 0.406f); val sd = floatArrayOf(0.229f, 0.224f, 0.225f)
                    for (i in 0 until n) {
                        val c = px[i]
                        fb.put(i, (((c shr 16) and 255) / 255f - mean[0]) / sd[0])
                        fb.put(n + i, (((c shr 8) and 255) / 255f - mean[1]) / sd[1])
                        fb.put(2 * n + i, ((c and 255) / 255f - mean[2]) / sd[2])
                    }
                    var out = ""
                    ai.onnxruntime.OnnxTensor.createTensor(env, fb, longArrayOf(1, 3, R.toLong(), R.toLong())).use { t ->
                        ses.run(mapOf("image" to t)).use { r ->
                            val o = (r[0] as ai.onnxruntime.OnnxTensor).floatBuffer
                            val mp = IntArray(n)
                            for (i in 0 until n) { val a = (o.get(i) * 255f).toInt().coerceIn(0, 255); mp[i] = (a shl 24) or 0xFFFFFF }
                            val m = Bitmap.createBitmap(mp, R, R, Bitmap.Config.ARGB_8888)
                            val os = java.io.ByteArrayOutputStream(); m.compress(Bitmap.CompressFormat.PNG, 100, os); m.recycle()
                            out = Base64.encodeToString(os.toByteArray(), Base64.NO_WRAP)
                        }
                    }
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(out)})")
                } catch (e: OutOfMemoryError) {
                    try { birSes?.close() } catch (x: Exception) {}; birSes = null; birKey = ""
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, 'memoria')")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }
        /** Descarga con avance: window.nativeModel(k, "progress"|"ok"|"error", bajado o mensaje, total) */
        @JavascriptInterface fun modelDownload(k: String) {
            hiloModelos.execute {
                try {
                    val partes = grupos[k] ?: listOf(k)
                    val total = partes.sumOf { catalogo[it]?.bytes ?: 0L }; var antes = 0L
                    for (p in partes) {
                        if (modelos.estado(p) != "ok") modelos.descargar(p) { b, _ -> js("window.nativeModel && window.nativeModel(${JSONObject.quote(k)}, 'progress', ${antes + b}, $total)") }
                        antes += catalogo[p]?.bytes ?: 0L
                    }
                    js("window.nativeModel && window.nativeModel(${JSONObject.quote(k)}, 'ok', 0, 0)")
                } catch (e: Throwable) {
                    js("window.nativeModel && window.nativeModel(${JSONObject.quote(k)}, 'error', ${JSONObject.quote(e.message ?: "No se pudo descargar")}, 0)")
                }
            }
        }

        /** UVDoc (MIT): malla de aplanado 2×45×31 (en -1..1) para una hoja ondulada, arrugada o curva.
            La foto llega pequeña; la malla se aplica en la página a resolución completa. */
        @JavascriptInterface fun unwarpGrid(id: String, b64: String) {
            hilo.execute {
                try {
                    val env = ai.onnxruntime.OrtEnvironment.getEnvironment()
                    val ruta = modelos.ruta("uvdoc") ?: throw IllegalStateException("Falta descargar el modelo")
                    val ses = uvSes ?: env.createSession(ruta, ai.onnxruntime.OrtSession.SessionOptions().apply { setIntraOpNumThreads(4) }).also { uvSes = it }
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    val src = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IllegalArgumentException("imagen no válida")
                    val IW = 488; val IH = 712
                    val bmp = Bitmap.createScaledBitmap(src, IW, IH, true); if (bmp !== src) src.recycle()
                    val n = IW * IH; val px = IntArray(n); bmp.getPixels(px, 0, IW, 0, 0, IW, IH); bmp.recycle()
                    val fb = java.nio.FloatBuffer.allocate(3 * n)
                    for (i in 0 until n) { val c = px[i]; fb.put(i, ((c shr 16) and 255) / 255f); fb.put(n + i, ((c shr 8) and 255) / 255f); fb.put(2 * n + i, (c and 255) / 255f) }
                    val sb = StringBuilder(32000).append('[')
                    ai.onnxruntime.OnnxTensor.createTensor(env, fb, longArrayOf(1, 3, IH.toLong(), IW.toLong())).use { t ->
                        ses.run(mapOf("image" to t)).use { r ->
                            @Suppress("UNCHECKED_CAST") val g = (r[0].value as Array<Array<Array<FloatArray>>>)[0]
                            var first = true
                            for (ch in 0..1) for (y in g[ch].indices) for (x in g[ch][y].indices) { if (!first) sb.append(','); sb.append(g[ch][y][x]); first = false }
                        }
                    }
                    sb.append(']')
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(sb.toString())})")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Escritura a mano → texto. trazos: JSON [[[x, y, t], …], …]. El modelo del idioma se descarga una vez. */
        @JavascriptInterface fun inkText(id: String, trazos: String, idioma: String) {
            hiloTr.execute {
                try {
                    val mid = com.google.mlkit.vision.digitalink.DigitalInkRecognitionModelIdentifier.fromLanguageTag(idioma.ifBlank { "es" })
                        ?: throw IllegalStateException("idioma no disponible")
                    val model = com.google.mlkit.vision.digitalink.DigitalInkRecognitionModel.builder(mid).build()
                    val mgr = com.google.mlkit.common.model.RemoteModelManager.getInstance()
                    if (!Tasks.await(mgr.isModelDownloaded(model))) {
                        js("window.nativeInkState && window.nativeInkState('download')")
                        Tasks.await(mgr.download(model, com.google.mlkit.common.model.DownloadConditions.Builder().build()))
                    }
                    val rec = com.google.mlkit.vision.digitalink.DigitalInkRecognition.getClient(
                        com.google.mlkit.vision.digitalink.DigitalInkRecognizerOptions.builder(model).build())
                    val ink = com.google.mlkit.vision.digitalink.Ink.builder()
                    val ts = org.json.JSONArray(trazos)
                    for (i in 0 until ts.length()) {
                        val st = com.google.mlkit.vision.digitalink.Ink.Stroke.builder(); val pts = ts.getJSONArray(i)
                        for (k in 0 until pts.length()) { val q = pts.getJSONArray(k); st.addPoint(com.google.mlkit.vision.digitalink.Ink.Point.create(q.getDouble(0).toFloat(), q.getDouble(1).toFloat(), q.getLong(2))) }
                        ink.addStroke(st.build())
                    }
                    val r = Tasks.await(rec.recognize(ink.build()))
                    rec.close()
                    val txt = r.candidates.firstOrNull()?.text ?: ""
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(txt)})")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Agrega un evento al calendario (abre la app de calendario para confirmar). */
        @JavascriptInterface fun addEvent(titulo: String, inicio: Long, todoElDia: Boolean) = runOnUiThread {
            runCatching {
                startActivity(Intent(Intent.ACTION_INSERT).setData(android.provider.CalendarContract.Events.CONTENT_URI)
                    .putExtra(android.provider.CalendarContract.Events.TITLE, titulo)
                    .putExtra(android.provider.CalendarContract.EXTRA_EVENT_BEGIN_TIME, inicio)
                    .putExtra(android.provider.CalendarContract.EXTRA_EVENT_END_TIME, inicio + 3600000L)
                    .putExtra(android.provider.CalendarContract.EXTRA_EVENT_ALL_DAY, todoElDia))
            }.onFailure { Toast.makeText(this@MainActivity, "No hay una app de calendario", Toast.LENGTH_SHORT).show() }
        }

        /** Guarda un contacto nuevo (abre Contactos para confirmar). */
        @JavascriptInterface fun addContact(nombre: String, telefono: String, correo: String, empresa: String, cargo: String, web: String) = runOnUiThread {
            runCatching {
                val i = Intent(android.provider.ContactsContract.Intents.Insert.ACTION).setType(android.provider.ContactsContract.RawContacts.CONTENT_TYPE)
                if (nombre.isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.NAME, nombre)
                if (telefono.isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.PHONE, telefono)
                if (correo.isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.EMAIL, correo)
                if (empresa.isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.COMPANY, empresa)
                if (cargo.isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.JOB_TITLE, cargo)
                if (web.isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.NOTES, web)
                startActivity(i)
            }.onFailure { Toast.makeText(this@MainActivity, "No se pudo abrir Contactos", Toast.LENGTH_SHORT).show() }
        }

        /** Selección con un toque (MediaPipe): devuelve la máscara del objeto que está en (x, y), 0..1. */
        @JavascriptInterface fun tapSegment(id: String, b64: String, x: Float, y: Float) {
            hilo.execute {
                try {
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IllegalArgumentException("imagen no válida")
                    val seg = toque ?: com.google.mediapipe.tasks.vision.interactivesegmenter.InteractiveSegmenter.createFromOptions(this@MainActivity,
                        com.google.mediapipe.tasks.vision.interactivesegmenter.InteractiveSegmenter.InteractiveSegmenterOptions.builder()
                            .setBaseOptions(com.google.mediapipe.tasks.core.BaseOptions.builder().setModelAssetPath("models/magic_touch.tflite").build())
                            .setOutputConfidenceMasks(true).setOutputCategoryMask(false).build()).also { toque = it }
                    val img = com.google.mediapipe.framework.image.BitmapImageBuilder(bmp).build()
                    val roi = com.google.mediapipe.tasks.vision.interactivesegmenter.InteractiveSegmenter.RegionOfInterest.create(
                        com.google.mediapipe.tasks.components.containers.NormalizedKeypoint.create(x, y))
                    val r = seg.segment(img, roi)
                    val masks = r.confidenceMasks().orElseThrow { IllegalStateException("sin máscara") }
                    // la máscara del objeto es la que tiene valor alto en el punto tocado
                    var best: java.nio.FloatBuffer? = null; var bw = 0; var bh = 0; var bv = -1f
                    for (m in masks) {
                        val fb = com.google.mediapipe.framework.image.ByteBufferExtractor.extract(m).order(java.nio.ByteOrder.nativeOrder()).asFloatBuffer()
                        val px = (x * (m.width - 1)).toInt().coerceIn(0, m.width - 1); val py = (y * (m.height - 1)).toInt().coerceIn(0, m.height - 1)
                        val v = fb.get(py * m.width + px)
                        if (v > bv) { bv = v; best = fb; bw = m.width; bh = m.height }
                    }
                    val fb = best ?: throw IllegalStateException("sin máscara")
                    val inv = bv < 0.5f
                    fb.rewind()
                    val px = IntArray(bw * bh)
                    for (i in px.indices) { var v = fb.get(); if (inv) v = 1f - v; val a = (v * 255f).toInt().coerceIn(0, 255); px[i] = (a shl 24) or 0xFFFFFF }
                    val mb = Bitmap.createBitmap(px, bw, bh, Bitmap.Config.ARGB_8888)
                    val o = java.io.ByteArrayOutputStream(); mb.compress(Bitmap.CompressFormat.PNG, 100, o); mb.recycle(); bmp.recycle()
                    js("window.nativeSeg && window.nativeSeg(${JSONObject.quote(id)}, ${JSONObject.quote(Base64.encodeToString(o.toByteArray(), Base64.NO_WRAP))})")
                } catch (e: Throwable) {
                    js("window.nativeSegError && window.nativeSegError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Traduce sin internet (el idioma se descarga una vez). Responde window.nativeTr(id, {text, from}). */
        @JavascriptInterface fun translate(id: String, texto: String, desde: String, hacia: String) {
            hiloTr.execute {
                try {
                    var origen = desde
                    if (origen == "auto") {
                        val idf = com.google.mlkit.nl.languageid.LanguageIdentification.getClient()
                        origen = Tasks.await(idf.identifyLanguage(texto.take(2000)))
                        idf.close()
                        if (origen == "und") throw IllegalStateException("no se pudo saber el idioma del texto")
                    }
                    val src = com.google.mlkit.nl.translate.TranslateLanguage.fromLanguageTag(origen) ?: throw IllegalStateException("idioma no disponible: $origen")
                    val dst = com.google.mlkit.nl.translate.TranslateLanguage.fromLanguageTag(hacia) ?: throw IllegalStateException("idioma no disponible: $hacia")
                    val out = StringBuilder()
                    if (src == dst) out.append(texto) else {
                        val tr = com.google.mlkit.nl.translate.Translation.getClient(
                            com.google.mlkit.nl.translate.TranslatorOptions.Builder().setSourceLanguage(src).setTargetLanguage(dst).build())
                        js("window.nativeTrState && window.nativeTrState(${JSONObject.quote(id)}, 'download')")
                        Tasks.await(tr.downloadModelIfNeeded(com.google.mlkit.common.model.DownloadConditions.Builder().build()))
                        js("window.nativeTrState && window.nativeTrState(${JSONObject.quote(id)}, 'translate')")
                        for ((i, linea) in texto.split("\n").withIndex()) {
                            if (i > 0) out.append('\n')
                            if (linea.isNotBlank()) out.append(Tasks.await(tr.translate(linea)))
                        }
                        tr.close()
                    }
                    val res = JSONObject().put("text", out.toString()).put("from", origen)
                    js("window.nativeTr && window.nativeTr(${JSONObject.quote(id)}, $res)")
                } catch (e: Exception) {
                    js("window.nativeTrError && window.nativeTrError(${JSONObject.quote(id)}, ${JSONObject.quote(e.message ?: "error")})")
                }
            }
        }

        /** Lee en voz alta. Responde window.nativeSpeak('start'|'done'|'error'). */
        @JavascriptInterface fun speak(texto: String, idioma: String) = runOnUiThread {
            val hablar = {
                val v = voz!!
                v.language = java.util.Locale.forLanguageTag(idioma.ifBlank { "es-US" })
                v.setOnUtteranceProgressListener(object : android.speech.tts.UtteranceProgressListener() {
                    override fun onStart(u: String?) { js("window.nativeSpeak && window.nativeSpeak('start')") }
                    override fun onDone(u: String?) { if (u == "fin") js("window.nativeSpeak && window.nativeSpeak('done')") }
                    @Deprecated("") override fun onError(u: String?) { js("window.nativeSpeak && window.nativeSpeak('error')") }
                })
                val partes = texto.split(Regex("(?<=[.!?\\n])")).map { it.trim() }.filter { it.isNotEmpty() }
                v.stop()
                partes.forEachIndexed { i, s ->
                    v.speak(s.take(3900), android.speech.tts.TextToSpeech.QUEUE_ADD, null, if (i == partes.size - 1) "fin" else "p$i")
                }
                if (partes.isEmpty()) js("window.nativeSpeak && window.nativeSpeak('done')")
            }
            if (voz != null && vozLista) hablar()
            else {
                voz?.shutdown()
                voz = android.speech.tts.TextToSpeech(this@MainActivity) { st ->
                    vozLista = st == android.speech.tts.TextToSpeech.SUCCESS
                    if (vozLista) runOnUiThread { hablar() } else js("window.nativeSpeak && window.nativeSpeak('error')")
                }
            }
        }
        @JavascriptInterface fun stopSpeak() = runOnUiThread { voz?.stop(); js("window.nativeSpeak && window.nativeSpeak('done')") }

        /** Abre la app de Contactos con los datos ya llenos (el usuario confirma y guarda). */
        @JavascriptInterface fun addContact(json: String) = runOnUiThread {
            try {
                val o = JSONObject(json)
                val i = Intent(android.provider.ContactsContract.Intents.Insert.ACTION).setType(android.provider.ContactsContract.RawContacts.CONTENT_TYPE)
                                if (o.optString("name").isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.NAME, o.optString("name"))
                if (o.optString("company").isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.COMPANY, o.optString("company"))
                if (o.optString("title").isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.JOB_TITLE, o.optString("title"))
                val tel = o.optJSONArray("phones") ?: JSONArray()
                if (tel.length() > 0) i.putExtra(android.provider.ContactsContract.Intents.Insert.PHONE, tel.getString(0))
                if (tel.length() > 1) i.putExtra(android.provider.ContactsContract.Intents.Insert.SECONDARY_PHONE, tel.getString(1))
                if (tel.length() > 2) i.putExtra(android.provider.ContactsContract.Intents.Insert.TERTIARY_PHONE, tel.getString(2))
                val mails = o.optJSONArray("emails") ?: JSONArray()
                if (mails.length() > 0) i.putExtra(android.provider.ContactsContract.Intents.Insert.EMAIL, mails.getString(0))
                if (mails.length() > 1) i.putExtra(android.provider.ContactsContract.Intents.Insert.SECONDARY_EMAIL, mails.getString(1))
                val datos = ArrayList<ContentValues>()
                if (o.optString("web").isNotBlank()) datos.add(ContentValues().apply {
                    put(android.provider.ContactsContract.Data.MIMETYPE, android.provider.ContactsContract.CommonDataKinds.Website.CONTENT_ITEM_TYPE)
                    put(android.provider.ContactsContract.CommonDataKinds.Website.URL, o.optString("web"))
                })
                if (o.optString("address").isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.POSTAL, o.optString("address"))
                if (o.optString("notes").isNotBlank()) i.putExtra(android.provider.ContactsContract.Intents.Insert.NOTES, o.optString("notes"))
                if (datos.isNotEmpty()) i.putParcelableArrayListExtra(android.provider.ContactsContract.Intents.Insert.DATA, datos)
                startActivity(i)
            } catch (e: Exception) {
                Toast.makeText(this@MainActivity, "No se pudo abrir Contactos: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }

        /** Acción pendiente (widget, acceso directo o aviso); se entrega una sola vez. */
        @JavascriptInterface fun takeAction(): String { val a = accionPendiente ?: ""; accionPendiente = null; return a }

        @JavascriptInterface fun isDark(): Boolean = esOscuro()

        /** Colores de la barra de estado (arriba) y de navegación (abajo) según la pantalla. */
        @JavascriptInterface fun setBars(arriba: String, abajo: String) = runOnUiThread {
            try {
                val a = Color.parseColor(arriba); val b = Color.parseColor(abajo)
                raiz.setBackgroundColor(a); barraAbajo.setBackgroundColor(b)
                val ctl = WindowCompat.getInsetsController(window, raiz)
                ctl.isAppearanceLightStatusBars = androidx.core.graphics.ColorUtils.calculateLuminance(a) > 0.6
                ctl.isAppearanceLightNavigationBars = androidx.core.graphics.ColorUtils.calculateLuminance(b) > 0.6
            } catch (e: Exception) { }
        }

        /** Avisos de vencimiento */
        @JavascriptInterface fun canNotify(): Boolean = Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(this@MainActivity, android.Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED
        @JavascriptInterface fun askNotify() = runOnUiThread {
            if (Build.VERSION.SDK_INT >= 33) pedirAvisos.launch(android.Manifest.permission.POST_NOTIFICATIONS) else js("window.nativeNotify && window.nativeNotify(true)")
        }
        @JavascriptInterface fun setReminder(id: String, titulo: String, texto: String, cuando: Double) =
            Recordatorio.programar(this@MainActivity, id, titulo, texto, cuando.toLong())
        @JavascriptInterface fun cancelReminder(id: String) = Recordatorio.cancelar(this@MainActivity, id)

        @JavascriptInterface fun copyText(texto: String) = runOnUiThread {
            val cm = getSystemService(CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("Documenta", texto))
            if (Build.VERSION.SDK_INT < 33) Toast.makeText(this@MainActivity, "Texto copiado", Toast.LENGTH_SHORT).show()
        }

        @JavascriptInterface fun shareText(texto: String) = runOnUiThread {
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, texto)
            startActivity(Intent.createChooser(send, "Compartir texto"))
        }

        @JavascriptInterface fun openUrl(url: String) = runOnUiThread {
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                .onFailure { Toast.makeText(this@MainActivity, "No se pudo abrir el enlace", Toast.LENGTH_SHORT).show() }
        }

        @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME
        @JavascriptInterface fun versionCode(): String = BuildConfig.VERSION_CODE.toString()

        /** Lee un archivo de internet (el JSON de versión). Corre fuera del hilo principal. */
        @JavascriptInterface fun httpGet(url: String): String = try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 8000; c.readTimeout = 8000
            c.setRequestProperty("Cache-Control", "no-cache")
            c.inputStream.bufferedReader().use { it.readText() }
        } catch (e: Exception) {
            "ERROR:" + (e.message ?: "sin conexión")
        }

        /** Descarga el APK nuevo en segundo plano y avisa con nativeUpdateReady() cuando está listo. */
        @JavascriptInterface fun installUpdate(url: String) {
            Thread {
                try {
                    val f = archivoActualizacion()
                    val prefs = getSharedPreferences("actualizacion", MODE_PRIVATE)
                    // Si ya se había descargado esta misma versión, no se baja otra vez
                    if (!(f.exists() && prefs.getString("url", "") == url && prefs.getLong("bytes", -1) == f.length())) {
                        val tmp = File(cacheDir, "actualizacion.tmp")
                        val c = URL(url).openConnection() as HttpURLConnection
                        c.instanceFollowRedirects = true
                        c.connectTimeout = 15000; c.readTimeout = 60000
                        c.inputStream.use { i -> tmp.outputStream().use { o -> i.copyTo(o) } }
                        if (!tmp.renameTo(f)) { tmp.copyTo(f, true); tmp.delete() }
                        prefs.edit().putString("url", url).putLong("bytes", f.length()).apply()
                    }
                    js("window.nativeUpdateReady && window.nativeUpdateReady()")
                } catch (e: Exception) {
                    js("window.nativeUpdate && window.nativeUpdate(${JSONObject.quote("No se pudo descargar la actualización: " + (e.message ?: ""))})")
                }
            }.start()
        }

        /** Instala la actualización ya descargada (la app se cierra y queda la versión nueva). */
        @JavascriptInterface fun applyUpdate() = runOnUiThread {
            val f = archivoActualizacion()
            if (f.exists()) instalarApk(f)
            else js("window.nativeUpdate && window.nativeUpdate('No hay actualización descargada')")
        }

        @JavascriptInterface
        fun finish(): Boolean {
            if (file == null) return false
            val lista = files.toList()
            return try {
                out?.close()
                out = null
                runOnUiThread { offer(lista) }
                true
            } catch (e: Exception) {
                false
            }
        }

        /** Igual que finish, pero abre directo el menú de compartir de Android */
        @JavascriptInterface
        fun finishShare(): Boolean {
            if (file == null) return false
            val lista = files.toList()
            val d = destino; destino = null
            return try {
                out?.close()
                out = null
                runOnUiThread { if (d != null) enviarA(lista, d) else share(lista, false) }
                true
            } catch (e: Exception) {
                false
            }
        }

        /** El próximo archivo va directo a un contacto: {"t":"wa","n":"50370000000"} o {"t":"mail","to":"a@b.com"} */
        @JavascriptInterface fun setTarget(json: String) { destino = runCatching { JSONObject(json) }.getOrNull() }

        /** Copia el archivo recibido al respaldo elegido (puede estar en Google Drive) */
        @JavascriptInterface
        fun finishBackup(): Boolean {
            val f = file ?: return false
            return try {
                out?.close(); out = null
                val u = getSharedPreferences("respaldo", MODE_PRIVATE).getString("uri", null) ?: return false
                Thread {
                    val ok = try { contentResolver.openOutputStream(Uri.parse(u), "wt")?.use { o -> f.inputStream().use { it.copyTo(o) } } != null } catch (e: Exception) { false }
                    js("window.nativeBackupDone && window.nativeBackupDone($ok)")
                }.start()
                true
            } catch (e: Exception) { false }
        }
        @JavascriptInterface fun pickBackup() { runOnUiThread { elegirRespaldo.launch("Documenta respaldo.zip") } }
        @JavascriptInterface fun backupName(): String {
            val u = getSharedPreferences("respaldo", MODE_PRIVATE).getString("uri", null) ?: return ""
            return runCatching { contentResolver.query(Uri.parse(u), arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0) else "" } ?: "" }.getOrDefault("respaldo")
        }
    }

    private fun mimeOf(f: File) = when (f.extension.lowercase()) {
        "jpg", "jpeg" -> "image/jpeg"
        "png" -> "image/png"
        "webp" -> "image/webp"
        "csv" -> "text/csv"
        "zip" -> "application/zip"
        "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        "txt" -> "text/plain"
        else -> "application/pdf"
    }

    private fun offer(lista: List<File>) {
        val esPdf = lista.size == 1 && mimeOf(lista[0]) == "application/pdf"
        val opciones = mutableListOf("Guardar en Descargas", "Compartir", "Enviar por correo")
        if (esPdf) opciones.add("Imprimir")
        val titulo = if (lista.size == 1) lista[0].name else "${lista.size} imágenes"
        AlertDialog.Builder(this)
            .setTitle(titulo)
            .setItems(opciones.toTypedArray()) { _, which ->
                when (which) {
                    0 -> { var ok = 0; lista.forEach { if (saveToDownloads(it, lista.size == 1)) ok++ }
                           if (lista.size > 1) Toast.makeText(this, "$ok imágenes guardadas en Descargas/Documenta", Toast.LENGTH_LONG).show() }
                    1 -> share(lista, false)
                    2 -> share(lista, true)
                    3 -> printPdf(lista[0])
                }
            }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    private fun printPdf(f: File) {
        val pm = getSystemService(PRINT_SERVICE) as android.print.PrintManager
        val adapter = object : android.print.PrintDocumentAdapter() {
            override fun onLayout(old: android.print.PrintAttributes?, nuevo: android.print.PrintAttributes, cancel: android.os.CancellationSignal?,
                                  cb: LayoutResultCallback, extras: Bundle?) {
                if (cancel?.isCanceled == true) { cb.onLayoutCancelled(); return }
                cb.onLayoutFinished(android.print.PrintDocumentInfo.Builder(f.name)
                    .setContentType(android.print.PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).build(), true)
            }
            override fun onWrite(pages: Array<out android.print.PageRange>, dest: android.os.ParcelFileDescriptor,
                                 cancel: android.os.CancellationSignal?, cb: WriteResultCallback) {
                try {
                    f.inputStream().use { i -> FileOutputStream(dest.fileDescriptor).use { o -> i.copyTo(o) } }
                    cb.onWriteFinished(arrayOf(android.print.PageRange.ALL_PAGES))
                } catch (e: Exception) { cb.onWriteFailed(e.message) }
            }
        }
        pm.print(f.nameWithoutExtension, adapter, null)
    }

    private fun saveToDownloads(f: File, avisar: Boolean = true): Boolean {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, f.name)
                    put(MediaStore.Downloads.MIME_TYPE, mimeOf(f))
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Documenta")
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: throw IllegalStateException("sin acceso a Descargas")
                contentResolver.openOutputStream(uri)!!.use { o -> f.inputStream().use { it.copyTo(o) } }
                if (avisar) Toast.makeText(this, "Guardado en Descargas/Documenta", Toast.LENGTH_LONG).show()
            } else {
                // Android 8 y 9: carpeta de la app (no pide permisos)
                val dir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS) ?: filesDir
                val dest = File(dir, f.name)
                f.copyTo(dest, overwrite = true)
                if (avisar) Toast.makeText(this, "Guardado en ${dest.absolutePath}", Toast.LENGTH_LONG).show()
            }
            return true
        } catch (e: Exception) {
            Toast.makeText(this, "No se pudo guardar: ${e.message}", Toast.LENGTH_LONG).show()
            return false
        }
    }

    /** Envío rápido a un contacto guardado (WhatsApp o correo) */
    private fun enviarA(lista: List<File>, d: JSONObject) {
        val uris = ArrayList(lista.map { FileProvider.getUriForFile(this, "$packageName.fileprovider", it) })
        val tipo = if (lista.all { mimeOf(it) == mimeOf(lista[0]) }) mimeOf(lista[0]) else "*/*"
        val send = (if (uris.size == 1) Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0])
                    else Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris))
            .setType(tipo).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newUri(contentResolver, lista[0].name, uris[0]).apply { uris.drop(1).forEach { addItem(ClipData.Item(it)) } }
        if (d.optString("t") == "wa") {
            val num = d.optString("n").filter { it.isDigit() }
            send.putExtra("jid", "$num@s.whatsapp.net")
            for (pkg in listOf("com.whatsapp", "com.whatsapp.w4b")) {
                try { startActivity(Intent(send).setPackage(pkg)); return } catch (e: Exception) { }
            }
            Toast.makeText(this, "WhatsApp no está instalado", Toast.LENGTH_LONG).show()
            share(lista, false)
        } else {
            send.putExtra(Intent.EXTRA_EMAIL, arrayOf(d.optString("to")))
            send.putExtra(Intent.EXTRA_SUBJECT, lista[0].nameWithoutExtension)
            send.selector = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:"))
            try { startActivity(send) } catch (e: Exception) { Toast.makeText(this, "No hay una app de correo instalada", Toast.LENGTH_LONG).show() }
        }
    }

    private fun share(lista: List<File>, correo: Boolean) {
        val uris = ArrayList(lista.map { FileProvider.getUriForFile(this, "$packageName.fileprovider", it) })
        val tipo = if (lista.all { mimeOf(it) == mimeOf(lista[0]) }) mimeOf(lista[0]) else "*/*"
        val send = (if (uris.size == 1) Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0])
                    else Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris))
            .setType(tipo)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newUri(contentResolver, lista[0].name, uris[0]).apply { uris.drop(1).forEach { addItem(ClipData.Item(it)) } }
        if (correo) {
            send.putExtra(Intent.EXTRA_SUBJECT, lista[0].nameWithoutExtension)
            send.selector = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:"))
            try { startActivity(send) } catch (e: Exception) {
                Toast.makeText(this, "No hay una app de correo instalada", Toast.LENGTH_LONG).show()
            }
        } else startActivity(Intent.createChooser(send, if (tipo == "application/pdf") "Compartir PDF" else "Compartir"))
    }
    /** Si la app se cerró sola la vez anterior, dice por qué (para poder reportarlo). */
    private fun avisarCierreAnterior() {
        if (Build.VERSION.SDK_INT < 30) return
        try {
            val am = getSystemService(ACTIVITY_SERVICE) as android.app.ActivityManager
            val x = am.getHistoricalProcessExitReasons(packageName, 0, 1).firstOrNull() ?: return
            val prefs = getSharedPreferences("cierre", MODE_PRIVATE)
            if (prefs.getLong("ts", 0L) == x.timestamp) return
            prefs.edit().putLong("ts", x.timestamp).apply()
            if (System.currentTimeMillis() - x.timestamp > 30 * 60 * 1000L) return
            val motivo = when (x.reason) {
                android.app.ApplicationExitInfo.REASON_CRASH_NATIVE -> "falla interna de un componente del teléfono"
                android.app.ApplicationExitInfo.REASON_CRASH -> "error de la app"
                android.app.ApplicationExitInfo.REASON_LOW_MEMORY -> "el teléfono se quedó sin memoria"
                android.app.ApplicationExitInfo.REASON_ANR -> "la app dejó de responder"
                else -> return
            }
            val detalle = "Motivo: $motivo\nVersión: ${packageManager.getPackageInfo(packageName, 0).versionName}\n${x.description ?: ""}"
            AlertDialog.Builder(this)
                .setTitle("La app se cerró la última vez")
                .setMessage(detalle)
                .setPositiveButton("Copiar detalle") { _, _ ->
                    val cm = getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager
                    cm.setPrimaryClip(android.content.ClipData.newPlainText("Documenta", detalle))
                    Toast.makeText(this, "Detalle copiado", Toast.LENGTH_SHORT).show()
                }
                .setNegativeButton("Cerrar", null)
                .show()
        } catch (e: Throwable) { }
    }

}
