// The parking decision engine: driving/stationary detection, zone matching,
// and session start/end — with ZERO dependency on the DOM, localStorage, or
// the Notification API. This is what makes the scenario simulator
// (simulate.html) trustworthy: it runs this exact same code, not a
// reimplementation that could quietly drift from the real app's behavior.
//
// Callers (js/app.js for the real app, js/simulate.js for the simulator)
// inject how zones/settings are read and how the "current session" is
// persisted, and receive events to update their own UI/storage/notifications.
//
// Requires js/geo.js to be loaded first (isInsideZone, isZoneActiveNow,
// distanceMeters, speedKmhBetween, estimateCost).

const STOPPED_SPEED_KMH = 4; // below this, considered stationary (walking pace and below)
const MIN_DRIVING_SECONDS = 25; // sustained speed above threshold before we trust it as "driving"

class ParkingEngine {
  /**
   * @param {() => Zone[]} getZones
   * @param {() => Settings} getSettings
   * @param {() => Session|null} getCurrentSession
   * @param {(session: Session|null) => void} setCurrentSession
   * @param {(event: object) => void} [onEvent] - see event types below.
   */
  constructor({ getZones, getSettings, getCurrentSession, setCurrentSession, onEvent }) {
    this.getZones = getZones;
    this.getSettings = getSettings;
    this.getCurrentSession = getCurrentSession;
    this.setCurrentSession = setCurrentSession;
    this.onEvent = onEvent || (() => {});
    this.reset();
  }

  /** Clears all in-memory motion-tracking state (not the persisted session/zones). */
  reset() {
    this.lastFix = null; // { position, time } of the previous GPS reading
    this.lastPosition = null;
    this.currentTime = null; // most recent fix's timestamp — see _now()
    this.motionState = "unknown"; // "unknown" | "driving" | "stationary"
    this.drivingSinceTs = null;
    this.stoppedSinceTs = null;
    this.hasBeenDrivingConfirmed = false; // true once MIN_DRIVING_SECONDS of driving speed observed
    this.overThresholdStreak = 0;
  }

  /**
   * "Now", for timestamping sessions — the timestamp of the most recent fix
   * fed in, falling back to the real clock. Using the fix's own time (rather
   * than a fresh Date.now()) is what lets the simulator run an entire trip
   * on a virtual clock while sharing this exact code path with the real app.
   */
  _now() {
    return this.currentTime != null ? this.currentTime : Date.now();
  }

  /**
   * Feed one GPS fix into the engine.
   * @param {[number, number]} position [lat, lon]
   * @param {number} time epoch ms
   * @param {number|null} [speedMps] browser-reported coords.speed, when available
   */
  feedPosition(position, time, speedMps = null) {
    this.currentTime = time;
    this.lastPosition = position;
    this._updateMotionState(position, time, speedMps);

    const current = this.getCurrentSession();
    if (current) {
      this._checkLeaveCondition(current, position);
    } else {
      this._checkZoneStatus(position);
    }

    this.lastFix = { position, time };
  }

  _updateMotionState(position, now, speedMps) {
    let speedKmh = null;
    if (typeof speedMps === "number" && speedMps >= 0) {
      speedKmh = speedMps * 3.6;
    } else if (this.lastFix) {
      speedKmh = speedKmhBetween(this.lastFix, { position, time: now });
    }
    if (speedKmh === null) return; // not enough data yet

    const settings = this.getSettings();

    if (speedKmh >= settings.drivingSpeedKmh) {
      if (this.motionState !== "driving") {
        this.motionState = "driving";
        this.drivingSinceTs = now;
      }
      this.stoppedSinceTs = null;
      if (!this.hasBeenDrivingConfirmed && now - this.drivingSinceTs >= MIN_DRIVING_SECONDS * 1000) {
        this.hasBeenDrivingConfirmed = true;
      }
      // Resuming driving is a strong, fast signal that an active session should
      // end — complements the distance-based check below, which can lag with
      // noisy GPS (e.g. leaving a covered car park).
      const current = this.getCurrentSession();
      if (current && this.hasBeenDrivingConfirmed) {
        this.endSession(current, "auto-drive");
      }
    } else if (speedKmh <= STOPPED_SPEED_KMH) {
      if (this.motionState !== "stationary") {
        this.motionState = "stationary";
        this.stoppedSinceTs = now;
      } else if (
        this.hasBeenDrivingConfirmed &&
        this.stoppedSinceTs &&
        now - this.stoppedSinceTs >= settings.stoppedConfirmMinutes * 60000 &&
        !this.getCurrentSession()
      ) {
        this._handleProbableParkEvent(position);
        this.hasBeenDrivingConfirmed = false; // require a fresh driving phase before firing again
      }
    }
    // Speed between the two thresholds is ambiguous (traffic light, slow
    // street) — deliberately keep the current state (hysteresis) rather than
    // flip-flopping.
  }

  /** Fired once when a driving→stopped transition completes while idle. */
  _handleProbableParkEvent(position) {
    const match = this._matchActiveZone(position);
    if (match) {
      this.startSession(match.id, "motion-auto");
    } else {
      // Outside a known zone we can't guess a tariff, so we deliberately don't
      // auto-start — the manual "Je me gare ici" action stays the fallback.
      this.onEvent({ type: "probableParkNoZone", position });
    }
  }

  /** While idle: reports the currently-matched active zone (or null) on every fix. */
  _checkZoneStatus(position) {
    const match = this._matchActiveZone(position);
    this.onEvent({ type: "zoneStatus", zone: match || null });
  }

  /** While parked: reports distance and auto-ends the session past the threshold. */
  _checkLeaveCondition(session, position) {
    const dist = distanceMeters(position, session.startPosition);
    const settings = this.getSettings();
    this.onEvent({ type: "distance", meters: dist });

    if (dist > settings.leaveThresholdMeters) {
      this.overThresholdStreak++;
      if (this.overThresholdStreak >= settings.confirmReadings) {
        this.endSession(session, "auto-gps");
      }
    } else {
      this.overThresholdStreak = 0;
    }
  }

  _matchActiveZone(position) {
    const zones = this.getZones();
    const now = new Date(this._now());
    return zones.find((z) => isInsideZone(position, z) && isZoneActiveNow(z, now)) || null;
  }

  matchZoneId(position) {
    const match = this._matchActiveZone(position);
    return match ? match.id : null;
  }

  /**
   * Starts a session at the engine's last known position.
   * `trigger`: "manual" | "zone-banner" | "motion-auto".
   */
  startSession(zoneId = null, trigger = "manual") {
    if (!this.lastPosition) return null;
    const session = {
      id: `s_${this._now()}`,
      startedAt: new Date(this._now()).toISOString(),
      startPosition: this.lastPosition,
      zoneId: zoneId || this.matchZoneId(this.lastPosition),
      startTrigger: trigger,
    };
    this.setCurrentSession(session);
    this.overThresholdStreak = 0;
    this.hasBeenDrivingConfirmed = false; // require a fresh driving phase before auto-ending
    const zone = this.getZones().find((z) => z.id === session.zoneId) || null;
    this.onEvent({ type: "sessionStarted", session, zone, trigger });
    return session;
  }

  /** `reason`: "manual" | "auto-gps" | "auto-drive". */
  endSession(session, reason) {
    const zones = this.getZones();
    const zone = zones.find((z) => z.id === session.zoneId) || null;
    const now = this._now();
    const durationMs = now - new Date(session.startedAt).getTime();
    const settings = this.getSettings();
    const cost = zone
      ? estimateCost(zone, durationMs)
      : Math.round(((durationMs / 3600000) * settings.defaultTariffPerHour) * 100) / 100;

    const record = {
      ...session,
      endedAt: new Date(now).toISOString(),
      endReason: reason,
      durationMs,
      estimatedCost: cost,
      zoneName: zone ? zone.name : null,
    };
    this.setCurrentSession(null);
    this.overThresholdStreak = 0;
    this.onEvent({ type: "sessionEnded", record, reason });
    return record;
  }
}

if (typeof module !== "undefined") {
  module.exports = { ParkingEngine };
}
