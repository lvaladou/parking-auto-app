package com.lvaladou.parkingauto

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.media.AudioAttributes
import android.media.RingtoneManager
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
        // _v2: a notification channel's sound/importance is frozen the first
        // time Android creates it — bumping the ID is the only way to apply
        // the switch to the alarm stream below on devices that already had
        // the old (quieter, notification-stream) channel.
        const val ALERT_CHANNEL_ID = "parking_auto_alerts_v2"
        private const val MAX_SESSIONS = 50
        private const val MAX_EVENTS = 200
        private const val EARTH_RADIUS_M = 6371000.0
        // Fixed per-kind notification IDs: each re-notify() call replaces the
        // previous one instead of stacking a new entry every minute, while
        // still re-alerting (sound/vibration/heads-up) each time, since we
        // never set setOnlyAlertOnce(true).
        private const val DEPARTURE_NOTIF_ID = 1001
        private const val ARRIVAL_NOTIF_ID = 1002

        // Shared across every ParkingNativeEngine instance (the service and
        // each plugin call each construct their own), since @Synchronized
        // alone locks on `this` and would do nothing to stop two concurrent
        // instances from racing on the same SharedPreferences-backed state
        // — which is exactly what caused drain() to be read twice before
        // either call's clear took effect, duplicating sessions/journal
        // entries in the UI.
        private val LOCK = Any()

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
            channel.enableVibration(true)
            channel.vibrationPattern = longArrayOf(0, 400, 200, 400, 200, 400)
            // Alarm stream, not notification stream: plays through "Alarm
            // volume" (usually kept up even when the ringer is low/silent)
            // and reaches you over road noise/car Bluetooth the way an
            // actual alarm clock would, unlike a regular notification ping.
            val alarmAttrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            val alarmSound = RingtoneManager.getActualDefaultRingtoneUri(appContext, RingtoneManager.TYPE_ALARM)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            channel.setSound(alarmSound, alarmAttrs)
            notificationManager.createNotificationChannel(channel)
            notificationManager.deleteNotificationChannel("parking_auto_alerts") // old, pre-_v2 channel
        }
    }

    // ---------- Settings ----------
    fun updateSettings(speedThresholdKmh: Double, confirmMinutes: Int, nagIntervalSeconds: Int) = synchronized(LOCK) {
        prefs.edit()
            .putFloat("speedThresholdKmh", speedThresholdKmh.toFloat())
            .putInt("confirmMinutes", confirmMinutes)
            .putInt("nagIntervalSeconds", nagIntervalSeconds)
            .apply()
    }

    private fun thresholdKmh() = prefs.getFloat("speedThresholdKmh", 25f).toDouble()
    private fun confirmMinutes() = prefs.getInt("confirmMinutes", 2)
    private fun nagIntervalMs() = prefs.getInt("nagIntervalSeconds", 60).toLong() * 1000L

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

    /** Last time the "awaiting" phase re-notified — cas 4 (arrivée) repeats
     * every nagIntervalMs() until you drive off (cas 1) or the status
     * button acknowledges it (acknowledgeAlert()). */
    private var lastNagTs: Long?
        get() = getLongOrNull("lastNagTs")
        set(v) = putLongOrNull("lastNagTs", v)

    /** cas 1 (départ) equivalent of cas2Phase/lastNagTs: "none" or
     * "awaiting". Repeats "as-tu arrêté ton paiement ?" every
     * nagIntervalMs() while still driving and unacknowledged, until either
     * the status button acknowledges it (acknowledgeAlert()) or you stop
     * again (update()'s below-threshold branch clears it too, since the
     * question becomes moot once you're no longer driving away). */
    private var cas1Phase: String
        get() = prefs.getString("cas1Phase", "none") ?: "none"
        set(v) = prefs.edit().putString("cas1Phase", v).apply()

    private var lastDepartureNagTs: Long?
        get() = getLongOrNull("lastDepartureNagTs")
        set(v) = putLongOrNull("lastDepartureNagTs", v)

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
    fun onFix(lat: Double, lon: Double, speedMps: Float?, time: Long): Double? = synchronized(LOCK) {
        var speedKmh: Double? = if (speedMps != null && speedMps >= 0f) speedMps * 3.6 else null
        if (speedKmh == null && hasFix()) {
            speedKmh = speedKmhBetween(fixLat(), fixLon(), fixTime(), lat, lon, time)
        }
        if (speedKmh != null) update(speedKmh, time)
        setFix(lat, lon, time)
        speedKmh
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
                    cas1Phase = "awaiting"
                    lastDepartureNagTs = now
                    notify(DEPARTURE_NOTIF_ID, "🚗 Oh oh…", "As-tu arrêté ton paiement ?")
                    val mins = Math.round(belowDurationMs / 60000.0)
                    logEvent(now, "Départ détecté (arrêté depuis $mins min) — notification \"as-tu arrêté ton paiement ?\"")
                }
            } else if (cas1Phase == "awaiting") {
                // Still driving, not yet acknowledged (opening the app clears
                // this — see drain()) — repeat like cas 4 does.
                val last = lastDepartureNagTs
                if (last == null || now - last >= nagIntervalMs()) {
                    lastDepartureNagTs = now
                    notify(DEPARTURE_NOTIF_ID, "🚗 Oh oh…", "As-tu arrêté ton paiement ?")
                    logEvent(now, "Rappel — notification \"as-tu arrêté ton paiement ?\"")
                }
            }
            belowSinceTs = null
            lastAboveTs = now
            // Any resumption of real speed cancels the arrival cycle entirely.
            cas2Phase = "none"
            dormantUntilTs = null
            lastNagTs = null
        } else {
            if (belowSinceTs == null) belowSinceTs = now
            // Stopping again makes "as-tu arrêté ton paiement ?" moot until
            // the next real departure — cas 2 (arrivée) takes over instead.
            cas1Phase = "none"
            lastDepartureNagTs = null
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
                lastNagTs = now
                if (currentSession() == null) startSession("motion-auto", now)
                notify(ARRIVAL_NOTIF_ID, "🅿️ Oh oh…", "As-tu bien pensé à payer ton stationnement ?")
                logEvent(now, "Arrêt prolongé détecté — notification \"as-tu payé ton stationnement ?\"")
            }
            return
        }
        // cas2Phase == "awaiting": already notified at least once — repeat
        // every nagIntervalMs() until cas 1 resets the cycle (driving off),
        // the status button acknowledges it (acknowledgeAlert()), or
        // provideEta() goes dormant.
        val last = lastNagTs
        if (last == null || now - last >= nagIntervalMs()) {
            lastNagTs = now
            notify(ARRIVAL_NOTIF_ID, "🅿️ Oh oh…", "As-tu bien pensé à payer ton stationnement ?")
            logEvent(now, "Rappel — notification \"as-tu payé ton stationnement ?\"")
        }
    }

    /** Mirrors js/engine.js's provideEta(): goes dormant for
     * (eta - confirmMinutes) minutes, then re-checks automatically. */
    // Returns a fresh statusSnapshot() so the UI can show the orange
    // "En mouvement" dormant state right away, instead of waiting for the
    // next GPS fix to come in (which may be a while, especially while
    // genuinely stationary) — mirrors js/engine.js's provideEta().
    fun provideEta(etaMinutes: Int, now: Long): JSONObject = synchronized(LOCK) {
        val dormantMinutes = maxOf(0, etaMinutes - confirmMinutes())
        dormantUntilTs = now + dormantMinutes * 60000L
        cas2Phase = "dormant"
        if (dormantMinutes == 0) checkCas2(now, confirmMinutes() * 60000L)
        logEvent(now, "ETA fourni : $etaMinutes min")
        statusSnapshot(null, now)
    }

    /** The status button's tap action — clears whichever alert (départ or
     * arrivée) is currently "awaiting", cancels its notification and stops
     * its repeat, without touching the current session: départ/arrivée are
     * decided purely from GPS (see update()/checkCas2()), the button only
     * ever mirrors that and lets you silence the alert. lastAboveTs is
     * cleared on the arrivée side for the same reason endSession() clears
     * it — otherwise checkCas2() would see the confirm window already
     * elapsed and re-arm "awaiting" on the very next fix. */
    fun acknowledgeAlert(now: Long): Unit = synchronized(LOCK) {
        if (cas1Phase == "awaiting") {
            cas1Phase = "none"
            lastDepartureNagTs = null
            notificationManager.cancel(DEPARTURE_NOTIF_ID)
            logEvent(now, "Statut confirmé (En mouvement)")
        }
        if (cas2Phase == "awaiting") {
            cas2Phase = "none"
            lastNagTs = null
            lastAboveTs = null
            dormantUntilTs = null
            notificationManager.cancel(ARRIVAL_NOTIF_ID)
            logEvent(now, "Statut confirmé (À l'arrêt)")
        }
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
        lastNagTs = null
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
    fun drain(): JSONObject = synchronized(LOCK) {
        val sessions = getJsonArray("sessions")
        val events = getJsonArray("events")
        prefs.edit().putString("sessions", "[]").putString("events", "[]").apply()
        JSONObject().apply {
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
        // Drives the status button: red (unacknowledged) exactly when the
        // current direction's alert is still "awaiting" — see acknowledgeAlert().
        val alertPending = (state == "above" && cas1Phase == "awaiting") ||
            (state == "below" && cas2Phase == "awaiting")
        return JSONObject().apply {
            put("speedKmh", speedKmh ?: JSONObject.NULL)
            put("state", state)
            put("belowSinceTs", belowSinceTs ?: JSONObject.NULL)
            put("lastAboveTs", lastAboveTs ?: JSONObject.NULL)
            put("confirmMs", confirmMs)
            put("cas2Phase", cas2Phase)
            put("dormantUntilTs", dormantUntilTs ?: JSONObject.NULL)
            put("alertPending", alertPending)
        }
    }

    /** Dismisses any pending alert — called when surveillance is turned off,
     * so a stale "as-tu payé ?" doesn't linger in the shade during vacation. */
    fun cancelAlerts() {
        notificationManager.cancel(DEPARTURE_NOTIF_ID)
        notificationManager.cancel(ARRIVAL_NOTIF_ID)
    }

    /** Called when surveillance is explicitly turned off — without this, a
     * multi-day gap before the next activation left belowSinceTs/lastAboveTs
     * stale, so the first departure/arrival after reactivating could report
     * a bogus duration (e.g. "stopped for 1241 min") inherited from however
     * long ago surveillance last ran, instead of starting fresh. Doesn't
     * touch sessions/events history or the current session, if any. */
    fun resetMotionState(): Unit = synchronized(LOCK) {
        belowSinceTs = null
        lastAboveTs = null
        cas2Phase = "none"
        dormantUntilTs = null
        lastNagTs = null
        cas1Phase = "none"
        lastDepartureNagTs = null
        cancelAlerts()
    }

    private fun notify(id: Int, title: String, body: String) {
        // Tapping the alert should land you on Accueil, where the status
        // button is, not wherever the app happened to be left open (e.g.
        // Réglages) — see MainActivity.onNewIntent.
        val openIntent = Intent(appContext, MainActivity::class.java).apply {
            putExtra("openView", "home")
        }
        val pendingIntent = PendingIntent.getActivity(
            appContext,
            id,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(appContext, ALERT_CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(body)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
        notificationManager.notify(id, builder.build())
    }
}
