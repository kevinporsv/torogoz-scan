package com.torogozstudio.scan

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import org.json.JSONObject

/** Avisos de documentos por vencer. Se guardan aquí para reprogramarlos al reiniciar el teléfono. */
class Recordatorio : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == "android.intent.action.MY_PACKAGE_REPLACED") {
            val todos = leer(ctx)
            for (id in todos.keys()) { val o = todos.getJSONObject(id); alarma(ctx, id, o.getLong("at")) }
            return
        }
        val id = intent.getStringExtra("id") ?: return
        val todos = leer(ctx)
        val o = todos.optJSONObject(id) ?: return
        todos.remove(id); guardar(ctx, todos)
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(NotificationChannel(CANAL, "Documentos por vencer", NotificationManager.IMPORTANCE_DEFAULT))
        val abrir = Intent(ctx, MainActivity::class.java).setAction("${ctx.packageName}.DOC").putExtra("doc", id)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pi = PendingIntent.getActivity(ctx, id.hashCode(), abrir, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val b = if (Build.VERSION.SDK_INT >= 26) android.app.Notification.Builder(ctx, CANAL) else @Suppress("DEPRECATION") android.app.Notification.Builder(ctx)
        b.setSmallIcon(R.drawable.ic_noti).setContentTitle(o.optString("title")).setContentText(o.optString("text"))
            .setStyle(android.app.Notification.BigTextStyle().bigText(o.optString("text")))
            .setContentIntent(pi).setAutoCancel(true).setColor(0xFF0B6B47.toInt())
        try { nm.notify(id.hashCode(), b.build()) } catch (e: SecurityException) { }
    }

    companion object {
        private const val CANAL = "vencimientos"
        private fun prefs(c: Context) = c.getSharedPreferences("recordatorios", Context.MODE_PRIVATE)
        private fun leer(c: Context) = try { JSONObject(prefs(c).getString("todos", "{}")!!) } catch (e: Exception) { JSONObject() }
        private fun guardar(c: Context, o: JSONObject) = prefs(c).edit().putString("todos", o.toString()).apply()
        private fun pi(c: Context, id: String) = PendingIntent.getBroadcast(c, id.hashCode(),
            Intent(c, Recordatorio::class.java).setAction("${c.packageName}.AVISO").putExtra("id", id),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        private fun alarma(c: Context, id: String, cuando: Long) {
            val am = c.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, maxOf(cuando, System.currentTimeMillis() + 5000), pi(c, id))
        }
        fun programar(c: Context, id: String, titulo: String, texto: String, cuando: Long) {
            val todos = leer(c)
            todos.put(id, JSONObject().put("title", titulo).put("text", texto).put("at", cuando))
            guardar(c, todos); alarma(c, id, cuando)
        }
        fun cancelar(c: Context, id: String) {
            val todos = leer(c); todos.remove(id); guardar(c, todos)
            (c.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(pi(c, id))
        }
    }
}
