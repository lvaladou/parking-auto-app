package com.lvaladou.parkingauto

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority

/**
 * Keeps requesting GPS fixes while the app is backgrounded or the screen is
 * locked — the one thing a PWA cannot do on Android. Exactly the mechanism
 * Waze itself relies on: a foreground service with an ongoing notification
 * is what Android grants unrestricted location access to; without it,
 * Android throttles or fully suspends a backgrounded app's location updates.
 */
class LocationForegroundService : Service() {
    private lateinit var fusedClient: FusedLocationProviderClient
    private lateinit var callback: LocationCallback

    companion object {
        const val CHANNEL_ID = "parking_auto_tracking"
        const val NOTIFICATION_ID = 1001

        /** Set by ParkingBgGeoPlugin; forwards each fix back to the JS layer. */
        var listener: ((lat: Double, lon: Double, speedMps: Float, accuracyM: Float, timeMs: Long) -> Unit)? = null
    }

    override fun onCreate() {
        super.onCreate()
        fusedClient = LocationServices.getFusedLocationProviderClient(this)
        callback = object : LocationCallback() {
            override fun onLocationResult(result: LocationResult) {
                val loc = result.lastLocation ?: return
                listener?.invoke(loc.latitude, loc.longitude, loc.speed, loc.accuracy, loc.time)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 5000L)
            .setMinUpdateIntervalMillis(3000L)
            .build()
        try {
            fusedClient.requestLocationUpdates(request, callback, mainLooper)
        } catch (e: SecurityException) {
            // Permissions were revoked between the JS-side request and this call — bail out cleanly.
            stopSelf()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        fusedClient.removeLocationUpdates(callback)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun buildNotification(): Notification {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Suivi de position",
                NotificationManager.IMPORTANCE_LOW,
            )
            channel.description = "Parking Auto surveille votre position pour détecter vos départs et arrivées."
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Parking Auto")
            .setContentText("Surveillance de votre trajet en cours…")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }
}
