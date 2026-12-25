package com.torogozstudio.scan

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

/** Widget de la pantalla de inicio: Escanear y Leer QR. */
class Widget : AppWidgetProvider() {
    override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) {
        for (id in ids) {
            val v = RemoteViews(ctx.packageName, R.layout.widget)
            v.setOnClickPendingIntent(R.id.wScan, abrir(ctx, "SCAN", 1))
            v.setOnClickPendingIntent(R.id.wQr, abrir(ctx, "QR", 2))
            v.setOnClickPendingIntent(R.id.wApp, abrir(ctx, "MAIN", 3))
            mgr.updateAppWidget(id, v)
        }
    }
    private fun abrir(ctx: Context, accion: String, rc: Int): PendingIntent {
        val i = Intent(ctx, MainActivity::class.java).setAction(if (accion == "MAIN") Intent.ACTION_MAIN else "${ctx.packageName}.$accion")
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(ctx, rc, i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}
