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
import org.json.JSONObject

/**
 * Keeps requesting GPS fixes while the app is backgrounded or the screen is
 * locked — the one thing a PWA cannot do on Android. Exactly the mechanism
 * Waze itself relies on: a foreground service with an ongoing notification
 * is what Android grants unrestricted location access to; without it,
 * Android throttles or fully suspends a backgrounded app's location updates.
 *
 * Every fix also feeds ParkingNativeEngine directly, here in the service —
 * not just forwarded to JS — because Android can stop or destroy
 * MainActivity's WebView (and with it, js/engine.js) to reclaim memory while
 * this service keeps running, which was silently breaking detection for as
 * long as that lasted. The engine decides and notifies on its own; the JS
 * side is only kept updated for the live debug display and to resync its
 * own history/journal once it's actually open again (see
 * ParkingBgGeoPlugin.drainEvents / js/app.js:syncNativeEvents).
 */
class LocationForegroundService : Service() {
    private lateinit var fusedClient: FusedLocationProviderClient
    private lateinit var callback: LocationCallback
    private lateinit var engine: ParkingNativeEngine

    companion object {
        const val CHANNEL_ID = "parking_auto_tracking"
        const val NOTIFICATION_ID = 1001

        /** Set by ParkingBgGeoPlugin; forwards each fix (plus the engine's
         * current status, for display) back to the JS layer. */
        var listener: ((lat: Double, lon: Double, speedMps: Float, accuracyM: Float, timeMs: Long, status: JSONObject) -> Unit)? = null
    }

    override fun onCreate() {
        super.onCreate()
        engine = ParkingNativeEngine(applicationContext)
        fusedClient = LocationServices.getFusedLocationProviderClient(this)
        callback = object : LocationCallback() {
            override fun onLocationResult(result: LocationResult) {
                val loc = result.lastLocation ?: return
                val deviceSpeed = if (loc.hasSpeed()) loc.speed else null
                val speedKmh = engine.onFix(loc.latitude, loc.longitude, deviceSpeed, loc.time)
                val status = engine.statusSnapshot(speedKmh, loc.time)
                listener?.invoke(loc.latitude, loc.longitude, loc.speed, loc.accuracy, loc.time, status)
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
