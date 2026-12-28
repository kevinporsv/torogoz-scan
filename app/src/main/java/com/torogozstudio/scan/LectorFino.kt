package com.torogozstudio.scan

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.nio.FloatBuffer
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Lector de texto preciso (PP-OCRv6 de PaddleOCR, Apache 2.0) con ONNX Runtime, todo dentro del teléfono:
 *  1) un modelo encuentra los renglones, también inclinados o de lado;
 *  2) otro lee cada renglón (letras latinas: español con tildes y ñ).
 * Adaptado de LectorFino.kt de validador-app (sin lo propio de ubicaciones de inventario).
 */
class LectorFino(rutaDet: String, rutaRec: String, hilos: Int = 4) : AutoCloseable {

    /** Imagen en 0xAARRGGBB, por filas */
    class Imagen(val px: IntArray, val ancho: Int, val alto: Int)

    /** Rectángulo girado: centro, largo (en la dirección del texto), alto y ángulo en radianes */
    class Caja(val cx: Float, val cy: Float, val largo: Float, val alto: Float, val ang: Float)

    /** texto: lo leído. conf: 0..1. caja: dónde está en la imagen */
    class Renglon(val texto: String, val conf: Float, val caja: Caja)

    private val env = OrtEnvironment.getEnvironment()
    private val det: OrtSession
    private val rec: OrtSession
    private val letras: CharArray          // letras[0] es el "blanco"

    init {
        OrtSession.SessionOptions().use { o ->
            o.setIntraOpNumThreads(hilos)
            o.setSessionLogLevel(ai.onnxruntime.OrtLoggingLevel.ORT_LOGGING_LEVEL_ERROR)
            det = env.createSession(rutaDet, o)
            rec = try { env.createSession(rutaRec, o) } catch (e: Exception) { det.close(); throw e }
        }
        letras = charArrayOf('\u0000') + (rec.metadata.customMetadata["character"] ?: throw IllegalStateException("El modelo no trae su alfabeto")).toCharArray()
    }

    override fun close() { det.close(); rec.close() }

    /** zona: solo renglones cuyo centro caiga dentro (fracciones 0..1 de la imagen: izquierda, arriba, derecha, abajo) */
    fun leer(im: Imagen, maxRenglones: Int = 24, limiteMs: Long = 8000): List<Renglon> {
        val t0 = System.currentTimeMillis()
        val cajas = buscar(im)
        // De arriba hacia abajo: si se acaba el tiempo, al menos el principio está leído
        val orden = cajas.sortedWith(compareBy({ it.cy }, { it.cx })).take(maxRenglones)
        val out = ArrayList<Renglon>()
        for (c in orden) {
            if (System.currentTimeMillis() - t0 > limiteMs) break
            leerCaja(im, c)?.let { out.add(it) }
        }
        // De arriba hacia abajo, como se lee
        return out.sortedWith(compareBy({ it.caja.cy }, { it.caja.cx }))
    }

    /* ---------------- 1) encontrar renglones ---------------- */

    private fun buscar(im: Imagen): List<Caja> {
        val r = min(1.5f, LADO.toFloat() / max(im.ancho, im.alto))
        val w = max(32, (im.ancho * r / 32).roundToInt() * 32); val h = max(32, (im.alto * r / 32).roundToInt() * 32)
        val x = FloatArray(3 * w * h); val n = w * h
        val fx = im.ancho.toFloat() / w; val fy = im.alto.toFloat() / h
        val k = max(1, ceil(max(fx, fy)).toInt().coerceAtMost(4)); val rgb = FloatArray(3)
        for (j in 0 until h) for (i in 0 until w) {
            var a = 0f; var b = 0f; var c = 0f
            for (v in 0 until k) for (u in 0 until k) {
                punto(im, (i + (u + .5f) / k) * fx - .5f, (j + (v + .5f) / k) * fy - .5f, rgb); a += rgb[0]; b += rgb[1]; c += rgb[2]
            }
            val q = 1f / (k * k * 255f); val p = j * w + i
            // El modelo espera azul, verde, rojo
            x[p] = (c * q - .485f) / .229f; x[n + p] = (b * q - .456f) / .224f; x[2 * n + p] = (a * q - .406f) / .225f
        }
        val mapa = correr(det, x, longArrayOf(1, 3, h.toLong(), w.toLong())) { t -> FloatArray(n).also { t.get(it) } }
        return cajasDe(mapa, w, h, fx, fy)
    }

    private fun cajasDe(m: FloatArray, w: Int, h: Int, fx: Float, fy: Float): List<Caja> {
        val visto = BooleanArray(w * h); val pila = IntArray(w * h); val out = ArrayList<Caja>()
        for (s in 0 until w * h) {
            if (visto[s] || m[s] <= UMBRAL) continue
            var n = 0; var fin = 0; pila[fin++] = s; visto[s] = true; var suma = 0f
            // extremos de cada fila: bastan para la envolvente
            val izq = HashMap<Int, Int>(); val der = HashMap<Int, Int>()
            while (n < fin) {
                val p = pila[n++]; val x = p % w; val y = p / w; suma += m[p]
                val a = izq[y]; if (a == null || x < a) izq[y] = x
                val b = der[y]; if (b == null || x > b) der[y] = x
                for (dy in -1..1) for (dx in -1..1) {
                    val xx = x + dx; val yy = y + dy
                    if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue
                    val q = yy * w + xx
                    if (!visto[q] && m[q] > UMBRAL) { visto[q] = true; pila[fin++] = q }
                }
            }
            if (fin < 12 || suma / fin < SEGURO) continue
            val pts = ArrayList<FloatArray>()
            for ((y, x) in izq) { pts.add(floatArrayOf(x * fx, y * fy)); pts.add(floatArrayOf(der[y]!! * fx, y * fy)) }
            val c = rectangulo(envolvente(pts)) ?: continue
            if (min(c.largo / fx, c.alto / fy) < 3) continue
            val d = c.largo * c.alto * AGRANDAR / (2 * (c.largo + c.alto))
            out.add(Caja(c.cx, c.cy, c.largo + 2 * d, c.alto + 2 * d, c.ang))
        }
        return out
    }

    private fun envolvente(p: List<FloatArray>): List<FloatArray> {
        val s = p.sortedWith(compareBy({ it[0] }, { it[1] })); if (s.size < 3) return s
        fun cruz(o: FloatArray, a: FloatArray, b: FloatArray) = (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
        val h = ArrayList<FloatArray>()
        for (q in s) { while (h.size >= 2 && cruz(h[h.size - 2], h[h.size - 1], q) <= 0) h.removeAt(h.size - 1); h.add(q) }
        val t = h.size + 1
        for (q in s.asReversed()) { while (h.size >= t && cruz(h[h.size - 2], h[h.size - 1], q) <= 0) h.removeAt(h.size - 1); h.add(q) }
        h.removeAt(h.size - 1); return h
    }

    /** Rectángulo de menor área que encierra los puntos, con el largo en la dirección del texto */
    private fun rectangulo(h: List<FloatArray>): Caja? {
        if (h.size < 3) return null
        var mejor = Float.MAX_VALUE; var res: Caja? = null
        for (i in h.indices) {
            val a = h[i]; val b = h[(i + 1) % h.size]; val l = hypot(b[0] - a[0], b[1] - a[1]); if (l < 1e-3f) continue
            val ux = (b[0] - a[0]) / l; val uy = (b[1] - a[1]) / l
            var u0 = Float.MAX_VALUE; var u1 = -Float.MAX_VALUE; var v0 = Float.MAX_VALUE; var v1 = -Float.MAX_VALUE
            for (p in h) { val u = p[0] * ux + p[1] * uy; val v = -p[0] * uy + p[1] * ux; u0 = min(u0, u); u1 = max(u1, u); v0 = min(v0, v); v1 = max(v1, v) }
            val area = (u1 - u0) * (v1 - v0); if (area >= mejor) continue
            mejor = area
            val cu = (u0 + u1) / 2; val cv = (v0 + v1) / 2
            var ang = atan2(uy, ux); var lw = u1 - u0; var lh = v1 - v0
            // El texto va por el lado largo; si es casi cuadrado, por el más horizontal
            val girar = if (max(lw, lh) >= 1.5f * min(lw, lh)) lh > lw else abs(sin(ang)) > abs(cos(ang))
            if (girar) { ang += (Math.PI / 2).toFloat(); val z = lw; lw = lh; lh = z }
            while (ang > Math.PI / 2) ang -= Math.PI.toFloat()
            while (ang <= -Math.PI / 2) ang += Math.PI.toFloat()
            res = Caja(cu * ux - cv * uy, cu * uy + cv * ux, lw, lh, ang)
        }
        return res
    }

    /* ---------------- 2) leer cada renglón ---------------- */

    private class Lectura(val texto: String, val conf: Float)

    private fun leerCaja(im: Imagen, c: Caja): Renglon? {
        var l = leerGirada(im, c, false); var caja = c
        // Texto muy inclinado o dudoso: puede estar de cabeza
        if (abs(c.ang) > 0.9f || l.conf < .75f) { val o = leerGirada(im, c, true); if (o.conf > l.conf) { l = o; caja = Caja(c.cx, c.cy, c.largo, c.alto, c.ang + Math.PI.toFloat()) } }
        if (l.texto.none { it.isLetterOrDigit() } || l.conf < .5f) return null
        return Renglon(l.texto.trim(), l.conf, caja)
    }

    private fun leerGirada(im: Imagen, c: Caja, alReves: Boolean): Lectura {
        val w = (c.largo * ALTO / max(1f, c.alto)).roundToInt().coerceIn(16, 1600); val ancho = max(w, 160)
        val x = FloatArray(3 * ALTO * ancho); val n = ALTO * ancho
        val a = c.ang + if (alReves) Math.PI.toFloat() else 0f; val ux = cos(a); val uy = sin(a)
        val paso = c.alto / ALTO; val pasoX = c.largo / w; val k = ceil(max(paso, pasoX)).toInt().coerceIn(1, 4); val rgb = FloatArray(3)
        for (j in 0 until ALTO) for (i in 0 until w) {
            var r = 0f; var g = 0f; var b = 0f
            for (v in 0 until k) for (u in 0 until k) {
                val s = (i + (u + .5f) / k) * pasoX - c.largo / 2; val t = (j + (v + .5f) / k) * paso - c.alto / 2
                punto(im, c.cx + s * ux - t * uy, c.cy + s * uy + t * ux, rgb); r += rgb[0]; g += rgb[1]; b += rgb[2]
            }
            val q = 1f / (k * k * 127.5f); val p = j * ancho + i
            x[p] = b * q - 1; x[n + p] = g * q - 1; x[2 * n + p] = r * q - 1
        }
        val m = letras.size
        val f = correr(rec, x, longArrayOf(1, 3, ALTO.toLong(), ancho.toLong())) { t -> val z = FloatArray(t.remaining()); t.get(z); Array(z.size / m) { z.copyOfRange(it * m, it * m + m) } }
        val sb = StringBuilder(); var suma = 0f; var cu = 0; var antes = 0
        for (p in f) {
            var b = 0; for (i in 1 until m) if (p[i] > p[b]) b = i
            if (b != 0 && b != antes) { sb.append(letras[b]); suma += p[b]; cu++ }
            antes = b
        }
        return Lectura(sb.toString(), if (cu > 0) suma / cu else 0f)
    }

    /* ---------------- ayudas ---------------- */

    private fun <T> correr(s: OrtSession, x: FloatArray, forma: LongArray, f: (FloatBuffer) -> T): T =
        OnnxTensor.createTensor(env, FloatBuffer.wrap(x), forma).use { t -> s.run(mapOf(s.inputNames.first() to t)).use { r -> f((r[0] as OnnxTensor).floatBuffer) } }

    /** Color en un punto entre píxeles (0..255) */
    private fun punto(im: Imagen, x: Float, y: Float, o: FloatArray) {
        val xx = x.coerceIn(0f, im.ancho - 1f); val yy = y.coerceIn(0f, im.alto - 1f)
        val x0 = xx.toInt(); val y0 = yy.toInt(); val x1 = min(x0 + 1, im.ancho - 1); val y1 = min(y0 + 1, im.alto - 1)
        val a = xx - x0; val b = yy - y0; val f0 = y0 * im.ancho; val f1 = y1 * im.ancho
        val p = im.px[f0 + x0]; val q = im.px[f0 + x1]; val r = im.px[f1 + x0]; val s = im.px[f1 + x1]
        val w0 = (1 - a) * (1 - b); val w1 = a * (1 - b); val w2 = (1 - a) * b; val w3 = a * b
        o[0] = (p shr 16 and 255) * w0 + (q shr 16 and 255) * w1 + (r shr 16 and 255) * w2 + (s shr 16 and 255) * w3
        o[1] = (p shr 8 and 255) * w0 + (q shr 8 and 255) * w1 + (r shr 8 and 255) * w2 + (s shr 8 and 255) * w3
        o[2] = (p and 255) * w0 + (q and 255) * w1 + (r and 255) * w2 + (s and 255) * w3
    }

    companion object {
        private const val LADO = 960
        private const val ALTO = 48
        private const val UMBRAL = .2f
        private const val SEGURO = .45f
        private const val AGRANDAR = 1.8f
    }
}
