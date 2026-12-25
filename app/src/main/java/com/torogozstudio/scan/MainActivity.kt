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

    private lateinit var web: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var cameraUri: Uri? = null
    private var apkPendiente: File? = null

    // OCR y códigos: una sola cola, para no saturar el teléfono
    private val hilo = Executors.newSingleThreadExecutor()
    private val lectorTexto by lazy { TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS) }
    private val lectorCodigos by lazy { BarcodeScanning.getClient() }

    private val takePicture = registerForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = cameraUri
        deliver(if (ok && uri != null) arrayOf(uri) else null)
    }
    private val pickMany = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        deliver(if (uris.isNullOrEmpty()) null else uris.toTypedArray())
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
                ModuleInstallRequest.newBuilder().addApi(lectorTexto).addApi(lectorCodigos).build()
            )
        } catch (e: Throwable) { }

        // Pantalla completa de borde a borde; el contenido se separa de las barras del sistema
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val root = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#00A862")) }
        web = WebView(this)
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)
        WindowCompat.getInsetsController(window, root).isAppearanceLightStatusBars = false
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        // Los archivos de assets/www se sirven desde un origen https propio (IndexedDB, Workers, etc.)
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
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
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assetLoader.shouldInterceptRequest(request.url)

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
                val mime = when {
                    tipos.any { it.contains("pdf") } -> "application/pdf"
                    tipos.any { it.contains("zip") } -> "*/*"   // los .zip llegan con tipos distintos según la app
                    else -> "image/*"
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

        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    override fun onResume() {
        super.onResume()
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
        hilo.shutdown()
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
    private fun analizarImagen(bytes: ByteArray, conTexto: Boolean): JSONObject {
        val bmp: Bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            ?: throw IllegalArgumentException("imagen no válida")
        val w = bmp.width.toDouble(); val h = bmp.height.toDouble()
        val img = InputImage.fromBitmap(bmp, 0)
        val res = JSONObject()
        if (conTexto) {
            val t = Tasks.await(lectorTexto.process(img))
            val lineas = JSONArray()
            for (b in t.textBlocks) for (l in b.lines) {
                val r = l.boundingBox ?: continue
                lineas.put(JSONArray().put(l.text).put(r.left / w).put(r.top / h).put(r.width() / w).put(r.height() / h))
            }
            res.put("text", t.text)
            res.put("lines", lineas)
        }
        val codigos = JSONArray()
        for (c in Tasks.await(lectorCodigos.process(img))) {
            val v = c.rawValue ?: continue
            codigos.put(JSONObject().put("type", tipoCodigo(c.format)).put("value", v).put("url", c.url?.url ?: ""))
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

        /** Solo códigos (QR, barras). Responde igual que ocr. */
        @JavascriptInterface fun codes(id: String, b64: String) = scan(id, b64, false)

        private fun scan(id: String, b64: String, conTexto: Boolean) {
            hilo.execute {
                try {
                    val json = analizarImagen(Base64.decode(b64, Base64.DEFAULT), conTexto)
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
    }

    private fun mimeOf(f: File) = when (f.extension.lowercase()) {
        "jpg", "jpeg" -> "image/jpeg"
        "png" -> "image/png"
        "zip" -> "application/zip"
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
}
