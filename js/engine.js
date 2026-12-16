// The parking decision engine — with ZERO dependency on the DOM,
// localStorage, or the Notification API. This is what makes the scenario
// simulator (simulate.html) trustworthy: it runs this exact same code, not
// a reimplementation that could quietly drift from the real app's behavior.
//
// The rule (symmetric, speed-only, with a buffer zone between two
// thresholds so real slow driving — traffic, a 30 km/h zone — doesn't read
// as "parked"):
//   - Speed stays >= drivingSpeedKmh for confirmMinutes straight -> fire
//     "arrêté" (you've been driving long enough that you've clearly left —
//     reminds you to stop paying).
//   - Speed stays < stoppedSpeedKmh for confirmMinutes straight -> fire
//     "payé" (you've been stopped long enough that you've clearly parked —
//     reminds you to pay).
//   - Speed between the two thresholds is ambiguous — the current state and
//     its confirmation timer are left untouched (hysteresis), rather than
//     resetting or advancing either streak.
// Each fires once per continuous streak, independently of whether a
// session is currently tracked — e.g. leaving a spot the app never saw you
// arrive at (it was already parked when the app started watching) still
// warns you to check you've stopped paying. When a "payé" fires, tracking
// starts (for duration/history); when "arrêté" fires, it ends whatever
// tracking was in progress, if any.
//
// Callers (js/app.js for the real app, js/simulate.js for the simulator)
// inject how settings are read and how the "current session" is persisted,
// and receive events to update their own UI/storage/notifications.
//
// Requires js/geo.js to be loaded first (speedKmhBetween).

class ParkingEngine {
  /**
   * @param {() => Settings} getSettings - { drivingSpeedKmh, stoppedSpeedKmh, confirmMinutes }
   * @param {() => Session|null} getCurrentSession
   * @param {(session: Session|null) => void} setCurrentSession
   * @param {() => MotionState|null} [getMotionState] - persists the above/below
   *   streak timers across page reloads (real mobile browsers routinely
   *   reload a backgrounded tab, e.g. after the screen locks — without this,
   *   every reload silently restarts the confirmation countdown from zero
   *   and a real stop/departure might never get far enough to fire).
   *   Omit for a one-shot run (e.g. the simulator) where that doesn't apply.
   * @param {(state: MotionState) => void} [setMotionState]
   * @param {(event: object) => void} [onEvent] - see event types below.
   */
  constructor({ getSettings, getCurrentSession, setCurrentSession, getMotionState, setMotionState, onEvent }) {
    this.getSettings = getSettings;
    this.getCurrentSession = getCurrentSession;
    this.setCurrentSession = setCurrentSession;
    this.getMotionState = getMotionState || (() => null);
    this.setMotionState = setMotionState || (() => {});
    this.onEvent = onEvent || (() => {});
    this.reset();
  }

  /** Clears all in-memory motion-tracking state (not the persisted session) —
   * or restores it from storage, when a previous run left some behind. */
  reset() {
    const saved = this.getMotionState();
    this.lastFix = saved?.lastFix ?? null; // { position, time } of the previous GPS reading
    this.currentTime = null; // most recent fix's timestamp — see _now()
    this.aboveSinceTs = saved?.aboveSinceTs ?? null; // when the current "speed >= threshold" streak began
    this.belowSinceTs = saved?.belowSinceTs ?? null; // when the current "speed < threshold" streak began
    this.firedAbove = saved?.firedAbove ?? false; // "arrêté" already fired for the current above-streak
    this.firedBelow = saved?.firedBelow ?? false; // "payé" already fired for the current below-streak
  }

  /** Snapshots the fields a reload needs to resume mid-streak. */
  _persistMotionState() {
    this.setMotionState({
      lastFix: this.lastFix,
      aboveSinceTs: this.aboveSinceTs,
      belowSinceTs: this.belowSinceTs,
      firedAbove: this.firedAbove,
      firedBelow: this.firedBelow,
    });
  }

  /**
   * "Now" — the timestamp of the most recent fix fed in, falling back to the
   * real clock. Using the fix's own time (rather than a fresh Date.now())
   * is what lets the simulator run an entire trip on a virtual clock while
   * sharing this exact code path with the real app.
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

    let speedKmh = null;
    if (typeof speedMps === "number" && speedMps >= 0) {
      speedKmh = speedMps * 3.6;
    } else if (this.lastFix) {
      speedKmh = speedKmhBetween(this.lastFix, { position, time });
    }

    if (speedKmh !== null) this._updateThreshold(speedKmh, time);

    this.lastFix = { position, time };
    this._persistMotionState();
  }

  _updateThreshold(speedKmh, now) {
    const settings = this.getSettings();
    const confirmMs = settings.confirmMinutes * 60000;
    let state = "ambiguous";
    let elapsedMs = 0;

    if (speedKmh >= settings.drivingSpeedKmh) {
      if (this.aboveSinceTs === null) {
        this.aboveSinceTs = now;
        this.firedAbove = false;
      }
      this.belowSinceTs = null;
      state = "above";
      elapsedMs = now - this.aboveSinceTs;
      if (!this.firedAbove && elapsedMs >= confirmMs) {
        this.firedAbove = true;
        const current = this.getCurrentSession();
        if (current) this.endSession(current, "auto-drive");
        else this.onEvent({ type: "leftUnconfirmed" }); // warn even with no tracked session
      }
    } else if (speedKmh < settings.stoppedSpeedKmh) {
      if (this.belowSinceTs === null) {
        this.belowSinceTs = now;
        this.firedBelow = false;
      }
      this.aboveSinceTs = null;
      state = "below";
      elapsedMs = now - this.belowSinceTs;
      if (!this.firedBelow && elapsedMs >= confirmMs) {
        this.firedBelow = true;
        if (!this.getCurrentSession()) this.startSession("motion-auto");
      }
    }
    // Between the two thresholds (e.g. slow traffic, a 30 km/h zone):
    // deliberately leave both streaks untouched — neither confirms nor
    // resets — so a dip into that range doesn't cost you your progress
    // toward either alert.

    // Diagnostic event, fired on every fix regardless of outcome — lets the
    // UI show live speed/streak state, which is the only practical way to
    // debug real-device GPS behavior (noise, missing speed field, etc.)
    // that a headless/simulated test can't reproduce.
    this.onEvent({ type: "speedUpdate", speedKmh, state, elapsedMs, confirmMs });
  }

  /** `trigger`: "manual" | "motion-auto". */
  startSession(trigger = "manual") {
    if (!this.lastFix) return null;
    const session = {
      id: `s_${this._now()}`,
      startedAt: new Date(this._now()).toISOString(),
      startPosition: this.lastFix.position,
      startTrigger: trigger,
    };
    this.setCurrentSession(session);
    this.onEvent({ type: "sessionStarted", session, trigger });
    return session;
  }

  /** `reason`: "manual" | "auto-drive". */
  endSession(session, reason) {
    const now = this._now();
    const durationMs = now - new Date(session.startedAt).getTime();
    const record = { ...session, endedAt: new Date(now).toISOString(), endReason: reason, durationMs };
    this.setCurrentSession(null);
    this.onEvent({ type: "sessionEnded", record, reason });
    return record;
  }
}

if (typeof module !== "undefined") {
  module.exports = { ParkingEngine };
}
