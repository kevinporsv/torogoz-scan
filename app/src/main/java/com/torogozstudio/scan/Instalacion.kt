package com.torogozstudio.scan

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.widget.Toast

/** Recibe el resultado de la instalación de una actualización. */
class Instalacion : BroadcastReceiver() {
    @Suppress("DEPRECATION")
    private fun confirmar(intent: Intent): Intent? =
        if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        else intent.getParcelableExtra(Intent.EXTRA_INTENT)

    override fun onReceive(ctx: Context, intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            // Android pide confirmar (la primera vez, o en Android 11 o menor): se muestra su ventana
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                confirmar(intent)?.let { ctx.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            }
            PackageInstaller.STATUS_SUCCESS -> { /* Android cierra la app; al abrirla ya es la versión nueva */ }
            else -> {
                val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "error desconocido"
                Toast.makeText(ctx, "No se pudo actualizar: $msg", Toast.LENGTH_LONG).show()
            }
        }
    }
}
