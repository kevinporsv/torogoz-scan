package com.torogozstudio.scan

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Modelos de IA que se descargan la primera vez que se usan (no van dentro del APK).
 *
 * Reutilizable en cualquier app de Torogoz Studio: se copia este archivo, se cambia el paquete
 * y se le pasa el catálogo de los modelos que esa app usa. Los archivos vienen del repositorio
 * público kevinporsv/torogoz-modelos y se comprueban con su SHA-256 antes de usarlos:
 * un archivo dañado o cambiado nunca se usa.
 *
 * Cada app guarda su propia copia (Android no deja leer los archivos privados de otra app).
 */
class ModelStore(private val ctx: Context, private val catalogo: Map<String, Modelo>, private val base: String = BASE) {

    /** archivo: ruta dentro del repositorio; sha256 fijo en la app; bytes: tamaño esperado */
    /** partes > 1: el archivo está partido en archivo.part0, .part1… (solo hace falta si se descarga de GitHub);
        la huella y el tamaño son del archivo completo */
    data class Modelo(val nombre: String, val archivo: String, val sha256: String, val bytes: Long, val partes: Int = 1)

    companion object {
        /** Hugging Face: un archivo por modelo. Copia de respaldo (en partes) en github.com/kevinporsv/torogoz-modelos */
        const val BASE = "https://huggingface.co/kevinporsv/torogoz-modelos/resolve/main/"
    }

    private val dir: File get() = File(ctx.filesDir, "modelos").apply { mkdirs() }
    private fun archivo(k: String) = File(dir, "$k.bin")
    private fun marca(k: String) = File(dir, "$k.sha256")

    /** "ok" (listo), "old" (hay uno viejo: cambió la versión), "none" (no se ha descargado) o "?" (clave desconocida) */
    fun estado(k: String): String {
        val m = catalogo[k] ?: return "?"
        val f = archivo(k); val s = marca(k)
        if (!f.exists() || !s.exists()) return "none"
        return if (s.readText().trim() == m.sha256 && f.length() == m.bytes) "ok" else "old"
    }

    /** Ruta del modelo listo para usar, o null si falta descargarlo */
    fun ruta(k: String): String? = if (estado(k) == "ok") archivo(k).absolutePath else null

    fun borrar(k: String) { archivo(k).delete(); marca(k).delete() }

    /** Lo que ocupa en el teléfono cada modelo descargado */
    fun ocupado(k: String): Long = if (archivo(k).exists()) archivo(k).length() else 0

    /**
     * Descarga y verifica. avance(bajado, total) se llama cada ~300 ms.
     * Lanza una excepción con un mensaje en español si algo falla; nunca deja un archivo a medias.
     */
    fun descargar(k: String, avance: (Long, Long) -> Unit) {
        val m = catalogo[k] ?: throw IllegalArgumentException("Modelo desconocido")
        val tmp = File(dir, "$k.part")
        try {
            val md = MessageDigest.getInstance("SHA-256")
            var bajado = 0L; var t = 0L
            FileOutputStream(tmp).use { out ->
                for (parte in 0 until m.partes) {
                    var url = URL(base + m.archivo + (if (m.partes > 1) ".part$parte" else ""))
                    var con: HttpURLConnection
                    var saltos = 0; var intentos = 0
                    while (true) {
                        con = url.openConnection() as HttpURLConnection
                        con.connectTimeout = 20000; con.readTimeout = 30000; con.instanceFollowRedirects = false
                        con.setRequestProperty("User-Agent", "torogoz-modelos/1")
                        val code = con.responseCode
                        if (code in 300..399 && saltos < 5) { url = URL(url, con.getHeaderField("Location")); con.disconnect(); saltos++; continue }
                        // muchas descargas seguidas: el servidor pide esperar un poco
                        if ((code == 429 || code == 503) && intentos < 4) {
                            val espera = (con.getHeaderField("Retry-After")?.toLongOrNull() ?: (5L * (intentos + 1))).coerceIn(2, 60)
                            con.disconnect(); intentos++; Thread.sleep(espera * 1000); continue
                        }
                        if (code == 429) throw IllegalStateException("El servidor de modelos está ocupado. Inténtalo en unos minutos.")
                        if (code != 200) throw IllegalStateException("El servidor respondió $code")
                        break
                    }
                    con.inputStream.use { inp ->
                        val buf = ByteArray(1 shl 16)
                        while (true) {
                            val n = inp.read(buf); if (n < 0) break
                            out.write(buf, 0, n); md.update(buf, 0, n); bajado += n
                            if (bajado > m.bytes + 1024) throw IllegalStateException("El archivo es más grande de lo esperado")
                            val ahora = System.currentTimeMillis(); if (ahora - t > 300) { t = ahora; avance(bajado, m.bytes) }
                        }
                    }
                    con.disconnect()
                }
            }
            val sha = md.digest().joinToString("") { "%02x".format(it) }
            if (sha != m.sha256 || bajado != m.bytes) throw IllegalStateException("La descarga llegó dañada. Inténtalo de nuevo.")
            archivo(k).delete()
            if (!tmp.renameTo(archivo(k))) throw IllegalStateException("No se pudo guardar el modelo")
            marca(k).writeText(m.sha256)
            avance(bajado, m.bytes)
        } catch (e: java.net.UnknownHostException) {
            throw IllegalStateException("Sin conexión a internet. Conéctate y vuelve a intentarlo.")
        } finally {
            tmp.delete()
        }
    }
}
