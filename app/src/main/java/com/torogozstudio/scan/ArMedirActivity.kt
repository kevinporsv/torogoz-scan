package com.torogozstudio.scan

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.opengl.Matrix
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.google.ar.core.Anchor
import com.google.ar.core.ArCoreApk
import com.google.ar.core.Config
import com.google.ar.core.Coordinates2d
import com.google.ar.core.DepthPoint
import com.google.ar.core.Frame
import com.google.ar.core.Plane
import com.google.ar.core.Point
import com.google.ar.core.Session
import com.google.ar.core.TrackingState
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10
import kotlin.math.sqrt

/** Medir con la cámara (ARCore): se apunta el centro de la pantalla y se agregan puntos. */
class ArMedirActivity : FragmentActivity(), GLSurfaceView.Renderer {
    private lateinit var gl: GLSurfaceView
    private lateinit var capa: Capa
    private lateinit var estado: TextView
    private lateinit var btnUnidad: Button
    private var sesion: Session? = null
    private var pedirInstalar = true
    private val fondo = FondoCamara()
    private val puntos = mutableListOf<Anchor>()
    @Volatile private var agregar = false
    @Volatile private var ancho = 1; @Volatile private var alto = 1
    private var unidad = 0  // 0 cm, 1 m, 2 pulg
    private var rotacion = 0

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        val raiz = FrameLayout(this)
        gl = GLSurfaceView(this).apply {
            preserveEGLContextOnPause = true; setEGLContextClientVersion(2); setEGLConfigChooser(8, 8, 8, 8, 16, 0)
            setRenderer(this@ArMedirActivity); renderMode = GLSurfaceView.RENDERMODE_CONTINUOUSLY
        }
        capa = Capa(this)
        estado = TextView(this).apply {
            setTextColor(Color.WHITE); textSize = 15f; setPadding(28, 18, 28, 18); gravity = Gravity.CENTER
            setBackgroundColor(0xCC0E1411.toInt()); text = "Mueve el teléfono despacio para reconocer la superficie"
        }
        fun boton(t: String, pri: Boolean = false, f: () -> Unit) = Button(this).apply {
            text = t; isAllCaps = false; textSize = 15f; setTextColor(Color.WHITE)
            setBackgroundColor(if (pri) 0xFF00A862.toInt() else 0x33FFFFFF); setOnClickListener { f() }
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { setMargins(8, 0, 8, 0) }
        }
        btnUnidad = boton("cm") { unidad = (unidad + 1) % 3; btnUnidad.text = arrayOf("cm", "m", "pulg")[unidad] }
        val barra = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; setPadding(8, 16, 8, 40); setBackgroundColor(0xCC0E1411.toInt())
            addView(boton("Deshacer") { synchronized(puntos) { puntos.removeLastOrNull()?.detach() } })
            addView(boton("+ Punto", true) { agregar = true })
            addView(btnUnidad)
            addView(boton("Cerrar") { finish() })
        }
        raiz.addView(gl, FrameLayout.LayoutParams(-1, -1))
        raiz.addView(capa, FrameLayout.LayoutParams(-1, -1))
        raiz.addView(estado, FrameLayout.LayoutParams(-1, -2, Gravity.TOP).apply { topMargin = 90 })
        raiz.addView(barra, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM))
        setContentView(raiz)
    }

    override fun onResume() {
        super.onResume()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), 7); return
        }
        if (sesion == null) {
            try {
                when (ArCoreApk.getInstance().requestInstall(this, pedirInstalar)) {
                    ArCoreApk.InstallStatus.INSTALL_REQUESTED -> { pedirInstalar = false; return }
                    else -> {}
                }
                val s = Session(this)
                val c = Config(s).apply {
                    planeFindingMode = Config.PlaneFindingMode.HORIZONTAL_AND_VERTICAL
                    focusMode = Config.FocusMode.AUTO
                    updateMode = Config.UpdateMode.LATEST_CAMERA_IMAGE
                    if (s.isDepthModeSupported(Config.DepthMode.AUTOMATIC)) depthMode = Config.DepthMode.AUTOMATIC
                }
                s.configure(c); sesion = s
            } catch (e: Throwable) {
                Toast.makeText(this, "Tu teléfono no puede medir con realidad aumentada. Usa «Medir en una foto».", Toast.LENGTH_LONG).show()
                finish(); return
            }
        }
        try { sesion?.resume() } catch (e: Throwable) { Toast.makeText(this, "No se pudo abrir la cámara.", Toast.LENGTH_LONG).show(); finish(); return }
        gl.onResume()
    }

    override fun onPause() { super.onPause(); gl.onPause(); sesion?.pause() }
    override fun onDestroy() { super.onDestroy(); sesion?.close(); sesion = null }
    override fun onRequestPermissionsResult(rc: Int, p: Array<out String>, r: IntArray) {
        super.onRequestPermissionsResult(rc, p, r)
        if (r.isEmpty() || r[0] != PackageManager.PERMISSION_GRANTED) { Toast.makeText(this, "Se necesita la cámara para medir.", Toast.LENGTH_LONG).show(); finish() }
    }

    override fun onSurfaceCreated(g: GL10?, c: EGLConfig?) { GLES20.glClearColor(0f, 0f, 0f, 1f); fondo.crear() }
    override fun onSurfaceChanged(g: GL10?, w: Int, h: Int) {
        GLES20.glViewport(0, 0, w, h); ancho = w; alto = h
        @Suppress("DEPRECATION") rotacion = windowManager.defaultDisplay.rotation
        sesion?.setDisplayGeometry(rotacion, w, h)
    }

    override fun onDrawFrame(g: GL10?) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT or GLES20.GL_DEPTH_BUFFER_BIT)
        val s = sesion ?: return
        try {
            s.setCameraTextureName(fondo.textura)
            val f = s.update()
            fondo.dibujar(f)
            val cam = f.camera
            val vista = FloatArray(16); val proy = FloatArray(16)
            cam.getViewMatrix(vista, 0); cam.getProjectionMatrix(proy, 0, 0.05f, 50f)
            val vp = FloatArray(16); Matrix.multiplyMM(vp, 0, proy, 0, vista, 0)
            // dónde cae el centro de la pantalla en el mundo
            var centro: FloatArray? = null
            if (cam.trackingState == TrackingState.TRACKING) {
                val hit = f.hitTest(ancho / 2f, alto / 2f).firstOrNull { h ->
                    when (val t = h.trackable) {
                        is Plane -> t.isPoseInPolygon(h.hitPose)
                        is DepthPoint -> true
                        is Point -> t.orientationMode == Point.OrientationMode.ESTIMATED_SURFACE_NORMAL
                        else -> false
                    }
                }
                if (hit != null) {
                    centro = floatArrayOf(hit.hitPose.tx(), hit.hitPose.ty(), hit.hitPose.tz())
                    if (agregar) { agregar = false; synchronized(puntos) { puntos.add(hit.createAnchor()) } }
                } else if (agregar) { agregar = false; runOnUiThread { Toast.makeText(this, "Apunta a una superficie que el teléfono ya reconoció", Toast.LENGTH_SHORT).show() } }
            }
            val mundo = synchronized(puntos) { puntos.filter { it.trackingState == TrackingState.TRACKING }.map { floatArrayOf(it.pose.tx(), it.pose.ty(), it.pose.tz()) } }
            val enPantalla = mundo.map { proyectar(vp, it) }
            val lista = mundo.toMutableList(); val pant = enPantalla.toMutableList()
            if (centro != null && mundo.isNotEmpty()) { lista.add(centro); pant.add(floatArrayOf(ancho / 2f, alto / 2f, 1f)) }
            val tramos = (1 until lista.size).map { i -> dist(lista[i - 1], lista[i]) }
            val msg = when {
                cam.trackingState != TrackingState.TRACKING -> "Mueve el teléfono despacio para reconocer la superficie"
                centro == null -> "Apunta el círculo a una superficie (piso, mesa, pared)"
                mundo.isEmpty() -> "Toca «+ Punto» donde empieza lo que quieres medir"
                else -> "Total: " + fmt(tramos.sum()) + (if (tramos.size > 1) " · ${tramos.size} tramos" else "")
            }
            capa.post { capa.poner(pant, tramos, centro != null); estado.text = msg }
        } catch (e: Throwable) { }
    }

    private fun proyectar(vp: FloatArray, p: FloatArray): FloatArray {
        val v = floatArrayOf(p[0], p[1], p[2], 1f); val r = FloatArray(4); Matrix.multiplyMV(r, 0, vp, 0, v, 0)
        if (r[3] <= 0f) return floatArrayOf(-1f, -1f, 0f)
        return floatArrayOf((r[0] / r[3] + 1f) / 2f * ancho, (1f - r[1] / r[3]) / 2f * alto, 1f)
    }
    private fun dist(a: FloatArray, b: FloatArray): Float { val dx = a[0] - b[0]; val dy = a[1] - b[1]; val dz = a[2] - b[2]; return sqrt(dx * dx + dy * dy + dz * dz) }
    fun fmt(m: Float): String = when (unidad) { 0 -> String.format("%.1f cm", m * 100); 1 -> String.format("%.2f m", m); else -> String.format("%.1f pulg", m / 0.0254f) }

    /** Dibuja los puntos, las líneas, las medidas y el círculo del centro. */
    inner class Capa(ctx: Context) : View(ctx) {
        private var pts: List<FloatArray> = emptyList(); private var tramos: List<Float> = emptyList(); private var ok = false
        private val linea = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFFFD400.toInt(); strokeWidth = 7f; style = Paint.Style.STROKE }
        private val punto = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFFFD400.toInt() }
        private val borde = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.BLACK; style = Paint.Style.STROKE; strokeWidth = 3f }
        private val texto = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE; textSize = 44f; isFakeBoldText = true; textAlign = Paint.Align.CENTER }
        private val caja = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xCC000000.toInt() }
        private val mira = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeWidth = 5f; style = Paint.Style.STROKE }
        fun poner(p: List<FloatArray>, t: List<Float>, centroOk: Boolean) { pts = p; tramos = t; ok = centroOk; invalidate() }
        override fun onDraw(c: Canvas) {
            for (i in 1 until pts.size) {
                val a = pts[i - 1]; val b = pts[i]; if (a[2] == 0f || b[2] == 0f) continue
                c.drawLine(a[0], a[1], b[0], b[1], linea)
                val t = fmt(tramos.getOrElse(i - 1) { 0f }); val mx = (a[0] + b[0]) / 2; val my = (a[1] + b[1]) / 2
                val w = texto.measureText(t); c.drawRoundRect(RectF(mx - w / 2 - 16, my - 50, mx + w / 2 + 16, my + 10), 18f, 18f, caja); c.drawText(t, mx, my - 6, texto)
            }
            for (p in pts) if (p[2] != 0f) { c.drawCircle(p[0], p[1], 14f, punto); c.drawCircle(p[0], p[1], 14f, borde) }
            mira.color = if (ok) Color.WHITE else 0x88FFFFFF.toInt()
            c.drawCircle(width / 2f, height / 2f, 34f, mira); c.drawCircle(width / 2f, height / 2f, 5f, punto)
        }
    }

    /** Imagen de la cámara de fondo (textura externa de ARCore). */
    class FondoCamara {
        var textura = -1
        private var prog = 0; private var aPos = 0; private var aTex = 0
        private val quad: FloatBuffer = buf(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f))
        private val tex: FloatBuffer = buf(FloatArray(8))
        private var listo = false
        fun crear() {
            val t = IntArray(1); GLES20.glGenTextures(1, t, 0); textura = t[0]
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textura)
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
            val vs = "attribute vec4 p; attribute vec2 t; varying vec2 v; void main(){ gl_Position = p; v = t; }"
            val fs = "#extension GL_OES_EGL_image_external : require\nprecision mediump float; varying vec2 v; uniform samplerExternalOES s; void main(){ gl_FragColor = texture2D(s, v); }"
            prog = GLES20.glCreateProgram()
            GLES20.glAttachShader(prog, shader(GLES20.GL_VERTEX_SHADER, vs)); GLES20.glAttachShader(prog, shader(GLES20.GL_FRAGMENT_SHADER, fs))
            GLES20.glLinkProgram(prog); aPos = GLES20.glGetAttribLocation(prog, "p"); aTex = GLES20.glGetAttribLocation(prog, "t")
        }
        fun dibujar(f: Frame) {
            if (f.hasDisplayGeometryChanged() || !listo) {
                f.transformCoordinates2d(Coordinates2d.OPENGL_NORMALIZED_DEVICE_COORDINATES, quad, Coordinates2d.TEXTURE_NORMALIZED, tex); listo = true
            }
            if (f.timestamp == 0L) return
            GLES20.glDisable(GLES20.GL_DEPTH_TEST); GLES20.glDepthMask(false)
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textura); GLES20.glUseProgram(prog)
            quad.position(0); tex.position(0)
            GLES20.glVertexAttribPointer(aPos, 2, GLES20.GL_FLOAT, false, 0, quad); GLES20.glVertexAttribPointer(aTex, 2, GLES20.GL_FLOAT, false, 0, tex)
            GLES20.glEnableVertexAttribArray(aPos); GLES20.glEnableVertexAttribArray(aTex)
            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
            GLES20.glDisableVertexAttribArray(aPos); GLES20.glDisableVertexAttribArray(aTex)
            GLES20.glDepthMask(true); GLES20.glEnable(GLES20.GL_DEPTH_TEST)
        }
        private fun shader(t: Int, src: String): Int { val s = GLES20.glCreateShader(t); GLES20.glShaderSource(s, src); GLES20.glCompileShader(s); return s }
        companion object { fun buf(a: FloatArray): FloatBuffer = ByteBuffer.allocateDirect(a.size * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().apply { put(a); position(0) } }
    }
}
