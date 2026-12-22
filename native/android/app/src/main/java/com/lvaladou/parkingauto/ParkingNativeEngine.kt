package com.lvaladou.parkingauto

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import androidx.core.app.NotificationCompat
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * A faithful Kotlin port of js/engine.js's ParkingEngine — same asymmetric
 * speed-threshold rule (instant departure / confirm-minutes arrival, single
 * notification per arrival cycle). It exists because the JS engine only runs
 * while MainActivity's WebView is alive, and Android can stop or destroy
 * that WebView to reclaim memory even while LocationForegroundService (and
 * its persistent notification) keeps running — which silently broke
 * detection for however long that lasted, with zero visible error. This
 * engine runs inside the service itself, so it keeps deciding regardless of
 * whether the app's UI is open, and posts its own notifications directly.
 *
 * State lives in SharedPreferences rather than in memory, so any instance
 * (service or plugin) can read/mutate the same persisted state without
 * needing to be the same object or run on the same thread as the one
 * receiving GPS fixes — mirrors js/engine.js's own persisted-motion-state
 * design (see js/store.js's motionState key), just backed by a different
 * storage.
 *
 * Keep this in sync BY HAND with js/engine.js — there is no shared source
 * between JS and Kotlin here, which is the one deliberate exception to this
 * project's "single engine, shared by PWA/simulator/native" rule.
 */
class ParkingNativeEngine(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private val appContext = context.applicationContext

    companion object {
        private const val PREFS_NAME = "parking_native_engine"
        const val ALERT_CHANNEL_ID = "parking_auto_alerts"
        private const val MAX_SESSIONS = 50
        private const val MAX_EVENTS = 200
        private const val EARTH_RADIUS_M = 6371000.0

        private val isoFormat = object : ThreadLocal<SimpleDateFormat>() {
            override fun initialValue(): SimpleDateFormat {
                val f = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
                f.timeZone = TimeZone.getTimeZone("UTC")
                return f
            }
        }

        private fun isoNow(ms: Long): String = isoFormat.get()!!.format(Date(ms))
        private fun parseIso(iso: String): Long = isoFormat.get()!!.parse(iso)?.time ?: 0L
    }

    init {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                ALERT_CHANNEL_ID,
                "Alertes stationnement",
                NotificationManager.IMPORTANCE_HIGH,
            )
            channel.description = "\"As-tu payé ?\" / \"as-tu arrêté ton paiement ?\""
            notificationManager.createNotificationChannel(channel)
        }
    }

    // ---------- Settings ----------
    @Synchronized
    fun updateSettings(speedThresholdKmh: Double, confirmMinutes: Int) {
        prefs.edit()
            .putFloat("speedThresholdKmh", speedThresholdKmh.toFloat())
            .putInt("confirmMinutes", confirmMinutes)
            .apply()
    }

    private fun thresholdKmh() = prefs.getFloat("speedThresholdKmh", 25f).toDouble()
    private fun confirmMinutes() = prefs.getInt("confirmMinutes", 2)

    // ---------- Persisted motion state (mirrors js/engine.js's MotionState) ----------
    private fun getLongOrNull(key: String): Long? {
        val v = prefs.getLong(key, -1L)
        return if (v == -1L) null else v
    }

    private fun putLongOrNull(key: String, value: Long?) {
        prefs.edit().putLong(key, value ?: -1L).apply()
    }

    private var belowSinceTs: Long?
        get() = getLongOrNull("belowSinceTs")
        set(v) = putLongOrNull("belowSinceTs", v)

    private var lastAboveTs: Long?
        get() = getLongOrNull("lastAboveTs")
        set(v) = putLongOrNull("lastAboveTs", v)

    private var cas2Phase: String
        get() = prefs.getString("cas2Phase", "none") ?: "none"
        set(v) = prefs.edit().putString("cas2Phase", v).apply()

    private var dormantUntilTs: Long?
        get() = getLongOrNull("dormantUntilTs")
        set(v) = putLongOrNull("dormantUntilTs", v)

    // ---------- Last GPS fix (fallback speed calc + session start position) ----------
    private fun hasFix(): Boolean = prefs.contains("fixLat")

    private fun setFix(lat: Double, lon: Double, time: Long) {
        prefs.edit()
            .putString("fixLat", lat.toString())
            .putString("fixLon", lon.toString())
            .putLong("fixTime", time)
            .apply()
    }

    private fun fixLat(): Double = prefs.getString("fixLat", "0")!!.toDouble()
    private fun fixLon(): Double = prefs.getString("fixLon", "0")!!.toDouble()
    private fun fixTime(): Long = prefs.getLong("fixTime", 0L)

    // ---------- Current session ----------
    private fun currentSession(): JSONObject? {
        val raw = prefs.getString("currentSession", null) ?: return null
        return JSONObject(raw)
    }

    private fun setCurrentSession(session: JSONObject?) {
        prefs.edit().putString("currentSession", session?.toString()).apply()
    }

    // ---------- Public entry point: feed one GPS fix ----------
    /** Mirrors js/engine.js's feedPosition(): computes speedKmh (device-
     * reported speed if available, else a distance/time fallback between
     * fixes), runs the decision update, then unconditionally remembers this
     * fix for next time. Returns the speedKmh used (or null), for the
     * caller to build a display snapshot from. */
    @Synchronized
    fun onFix(lat: Double, lon: Double, speedMps: Float?, time: Long): Double? {
        var speedKmh: Double? = if (speedMps != null && speedMps >= 0f) speedMps * 3.6 else null
        if (speedKmh == null && hasFix()) {
            speedKmh = speedKmhBetween(fixLat(), fixLon(), fixTime(), lat, lon, time)
        }
        if (speedKmh != null) update(speedKmh, time)
        setFix(lat, lon, time)
        return speedKmh
    }

    private fun speedKmhBetween(lat1: Double, lon1: Double, t1: Long, lat2: Double, lon2: Double, t2: Long): Double? {
        val elapsedSec = (t2 - t1) / 1000.0
        if (elapsedSec < 1) return null
        val meters = distanceMeters(lat1, lon1, lat2, lon2)
        return (meters / elapsedSec) * 3.6
    }

    private fun distanceMeters(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
        val toRad = { d: Double -> d * Math.PI / 180 }
        val dLat = toRad(lat2 - lat1)
        val dLon = toRad(lon2 - lon1)
        val h = sin(dLat / 2) * sin(dLat / 2) + cos(toRad(lat1)) * cos(toRad(lat2)) * sin(dLon / 2) * sin(dLon / 2)
        return 2 * EARTH_RADIUS_M * asin(min(1.0, sqrt(h)))
    }

    private fun update(speedKmh: Double, now: Long) {
        val threshold = thresholdKmh()
        val confirmMs = confirmMinutes() * 60000L
        val wasBelow = belowSinceTs != null

        if (speedKmh >= threshold) {
            if (wasBelow) {
                val belowDurationMs = now - belowSinceTs!!
                if (belowDurationMs >= confirmMs) {
                    val current = currentSession()
                    if (current != null) endSession(current, "auto-drive", now)
                    notify(now, "🚗 Oh oh…", "As-tu arrêté ton paiement ?")
                    val mins = Math.round(belowDurationMs / 60000.0)
                    logEvent(now, "Départ détecté (arrêté depuis $mins min) — notification \"as-tu arrêté ton paiement ?\"")
                }
            }
            belowSinceTs = null
            lastAboveTs = now
            // Any resumption of real speed cancels the arrival cycle entirely.
            cas2Phase = "none"
            dormantUntilTs = null
        } else {
            if (belowSinceTs == null) belowSinceTs = now
            checkCas2(now, confirmMs)
        }
    }

    private fun checkCas2(now: Long, confirmMs: Long) {
        if (cas2Phase == "dormant") {
            val until = dormantUntilTs
            if (until != null && now < until) return // still asleep
            cas2Phase = "none" // wake up and fall through to re-check below
        }

        if (cas2Phase == "none") {
            val lastAbove = lastAboveTs
            if (lastAbove != null && now - lastAbove >= confirmMs) {
                cas2Phase = "awaiting"
                if (currentSession() == null) startSession("motion-auto", now)
                notify(now, "🅿️ Oh oh…", "As-tu bien pensé à payer ton stationnement ?")
                logEvent(now, "Arrêt prolongé détecté — notification \"as-tu payé ton stationnement ?\"")
            }
            return
        }
        // cas2Phase == "awaiting": already notified once — stay silent until
        // cas 1 resets the cycle (driving off) or provideEta() goes dormant.
    }

    /** Mirrors js/engine.js's provideEta(): goes dormant for
     * (eta - confirmMinutes) minutes, then re-checks automatically. */
    @Synchronized
    fun provideEta(etaMinutes: Int, now: Long) {
        val dormantMinutes = maxOf(0, etaMinutes - confirmMinutes())
        dormantUntilTs = now + dormantMinutes * 60000L
        cas2Phase = "dormant"
        if (dormantMinutes == 0) checkCas2(now, confirmMinutes() * 60000L)
        logEvent(now, "ETA fourni : $etaMinutes min")
    }

    @Synchronized
    fun startManualSession(now: Long): JSONObject? {
        if (!hasFix()) return null
        return startSession("manual", now)
    }

    @Synchronized
    fun endManualSession(now: Long): JSONObject? {
        val current = currentSession() ?: return null
        return endSession(current, "manual", now)
    }

    private fun startSession(trigger: String, now: Long): JSONObject {
        val session = JSONObject().apply {
            put("id", "s_$now")
            put("startedAt", isoNow(now))
            put("startPosition", JSONArray().apply { put(fixLat()); put(fixLon()) })
            put("startTrigger", trigger)
        }
        setCurrentSession(session)
        logEvent(now, "Session démarrée (${if (trigger == "motion-auto") "détection auto" else "manuel"})")
        return session
    }

    private fun endSession(session: JSONObject, reason: String, now: Long): JSONObject {
        val startedAtMs = parseIso(session.getString("startedAt"))
        val durationMs = now - startedAtMs
        val record = JSONObject(session.toString()).apply {
            put("endedAt", isoNow(now))
            put("endReason", reason)
            put("durationMs", durationMs)
        }
        setCurrentSession(null)
        // Ending a session always resolves the arrival cycle — see
        // js/engine.js's endSession() for why (a manual stop bypasses the
        // reset that only the auto-drive path gets in update()).
        cas2Phase = "none"
        dormantUntilTs = null
        lastAboveTs = null
        addSessionRecord(record)
        val mins = Math.round(durationMs / 60000.0)
        logEvent(now, "Session terminée ($mins min, ${if (reason == "auto-drive") "redémarrage auto" else "manuel"})")
        return record
    }

    // ---------- Bounded persisted lists, drained by JS when the app resumes ----------
    private fun addSessionRecord(record: JSONObject) {
        val arr = getJsonArray("sessions")
        arr.put(record)
        while (arr.length() > MAX_SESSIONS) arr.remove(0)
        prefs.edit().putString("sessions", arr.toString()).apply()
    }

    private fun logEvent(ts: Long, message: String) {
        val arr = getJsonArray("events")
        arr.put(JSONObject().apply { put("ts", isoNow(ts)); put("message", message) })
        while (arr.length() > MAX_EVENTS) arr.remove(0)
        prefs.edit().putString("events", arr.toString()).apply()
    }

    private fun getJsonArray(key: String): JSONArray {
        val raw = prefs.getString(key, null) ?: return JSONArray()
        return JSONArray(raw)
    }

    /** Called from JS whenever the app opens or resumes — returns and clears
     * everything recorded since the last drain, plus the current session
     * (if any), so the UI/Historique/Journal can catch up. */
    @Synchronized
    fun drain(): JSONObject {
        val sessions = getJsonArray("sessions")
        val events = getJsonArray("events")
        prefs.edit().putString("sessions", "[]").putString("events", "[]").apply()
        return JSONObject().apply {
            put("sessions", sessions)
            put("events", events)
            put("currentSession", currentSession() ?: JSONObject.NULL)
        }
    }

    /** Snapshot for the live debug line — mirrors js/engine.js's
     * "speedUpdate" event shape so js/app.js's updateDebugInfo() can be
     * reused as-is. */
    fun statusSnapshot(speedKmh: Double?, now: Long): JSONObject {
        val threshold = thresholdKmh()
        val confirmMs = confirmMinutes() * 60000L
        val state = if (speedKmh != null && speedKmh >= threshold) "above" else "below"
        return JSONObject().apply {
            put("speedKmh", speedKmh ?: JSONObject.NULL)
            put("state", state)
            put("belowSinceTs", belowSinceTs ?: JSONObject.NULL)
            put("lastAboveTs", lastAboveTs ?: JSONObject.NULL)
            put("confirmMs", confirmMs)
            put("cas2Phase", cas2Phase)
            put("dormantUntilTs", dormantUntilTs ?: JSONObject.NULL)
        }
    }

    private fun notify(now: Long, title: String, body: String) {
        val builder = NotificationCompat.Builder(appContext, ALERT_CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(body)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
        notificationManager.notify((now % Int.MAX_VALUE).toInt(), builder.build())
    }
}
