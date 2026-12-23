package com.lvaladou.parkingauto

import android.Manifest
import android.content.Intent
import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/**
 * Bridges LocationForegroundService's GPS fixes to js/app.js. Mirrors
 * navigator.geolocation.watchPosition's shape closely enough that app.js
 * only needs a thin adapter (see js/native-bridge.js) — the actual decision
 * engine (js/engine.js) is untouched and shared with the PWA build.
 */
@CapacitorPlugin(
    name = "ParkingBgGeo",
    permissions = [
        Permission(
            strings = [Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION],
            alias = "location",
        ),
        Permission(strings = [Manifest.permission.ACCESS_BACKGROUND_LOCATION], alias = "backgroundLocation"),
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications"),
    ],
)
class ParkingBgGeoPlugin : Plugin() {

    override fun load() {
        LocationForegroundService.listener = { lat, lon, speedMps, accuracyM, timeMs, status ->
            val data = JSObject()
            data.put("latitude", lat)
            data.put("longitude", lon)
            data.put("speedMps", speedMps.toDouble())
            data.put("accuracy", accuracyM.toDouble())
            data.put("time", timeMs)
            data.put("status", JSObject(status.toString()))
            notifyListeners("location", data)
        }
    }

    @PluginMethod
    override fun checkPermissions(call: PluginCall) {
        val result = JSObject()
        result.put("location", getPermissionState("location").toString())
        result.put("backgroundLocation", getPermissionState("backgroundLocation").toString())
        result.put("notifications", getPermissionState("notifications").toString())
        call.resolve(result)
    }

    @PluginMethod
    override fun requestPermissions(call: PluginCall) {
        // Foreground location must be granted before Android will even show the
        // "Allow all the time" background-location prompt, so request them in
        // two steps rather than all at once.
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "foregroundLocationCallback")
        } else {
            foregroundLocationCallback(call)
        }
    }

    @PermissionCallback
    private fun foregroundLocationCallback(call: PluginCall) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            resolvePermissionResult(call)
            return
        }
        if (getPermissionState("backgroundLocation") != PermissionState.GRANTED) {
            requestPermissionForAlias("backgroundLocation", call, "backgroundLocationCallback")
        } else {
            backgroundLocationCallback(call)
        }
    }

    @PermissionCallback
    private fun backgroundLocationCallback(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            getPermissionState("notifications") != PermissionState.GRANTED
        ) {
            requestPermissionForAlias("notifications", call, "notificationsCallback")
        } else {
            resolvePermissionResult(call)
        }
    }

    @PermissionCallback
    private fun notificationsCallback(call: PluginCall) {
        resolvePermissionResult(call)
    }

    private fun resolvePermissionResult(call: PluginCall) {
        val result = JSObject()
        result.put("location", getPermissionState("location").toString())
        result.put("backgroundLocation", getPermissionState("backgroundLocation").toString())
        result.put("notifications", getPermissionState("notifications").toString())
        call.resolve(result)
    }

    @PluginMethod
    fun start(call: PluginCall) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("Location permission not granted")
            return
        }
        try {
            val intent = Intent(context, LocationForegroundService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
            call.resolve()
        } catch (e: Exception) {
            // Surface this to JS instead of failing silently — e.g. Android
            // can refuse startForegroundService() in some background-start
            // edge cases, which would otherwise look identical to the service
            // simply never having been asked to start.
            call.reject("startForegroundService failed: ${e.message}", e)
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        context.stopService(Intent(context, LocationForegroundService::class.java))
        ParkingNativeEngine(context).resetMotionState()
        call.resolve()
    }

    // ---------- ParkingNativeEngine bridge ----------
    // The decision logic (départ/arrivée) runs in ParkingNativeEngine, inside
    // LocationForegroundService, independent of this plugin's own lifecycle —
    // these methods just read/write its SharedPreferences-backed state, so
    // they work whether or not the service happens to be running right now.

    @PluginMethod
    fun updateSettings(call: PluginCall) {
        val threshold = call.getDouble("speedThresholdKmh") ?: 25.0
        val confirmMinutes = call.getInt("confirmMinutes") ?: 2
        val nagIntervalSeconds = call.getInt("nagIntervalSeconds") ?: 60
        ParkingNativeEngine(context).updateSettings(threshold, confirmMinutes, nagIntervalSeconds)
        call.resolve()
    }

    @PluginMethod
    fun drainEvents(call: PluginCall) {
        val result = ParkingNativeEngine(context).drain()
        call.resolve(JSObject(result.toString()))
    }

    @PluginMethod
    fun startManualSession(call: PluginCall) {
        val session = ParkingNativeEngine(context).startManualSession(System.currentTimeMillis())
        val result = JSObject()
        if (session != null) result.put("session", JSObject(session.toString()))
        call.resolve(result)
    }

    @PluginMethod
    fun endManualSession(call: PluginCall) {
        val record = ParkingNativeEngine(context).endManualSession(System.currentTimeMillis())
        val result = JSObject()
        if (record != null) result.put("record", JSObject(record.toString()))
        call.resolve(result)
    }

    @PluginMethod
    fun provideEta(call: PluginCall) {
        val minutes = call.getInt("minutes") ?: 0
        ParkingNativeEngine(context).provideEta(minutes, System.currentTimeMillis())
        call.resolve()
    }
}
