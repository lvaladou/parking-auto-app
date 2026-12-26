// The parking decision engine for the web/PWA path (no Capacitor — e.g.
// iPhone, or a desktop/browser install), with ZERO dependency on the DOM,
// localStorage, or the Notification API. The native Android app instead
// runs ParkingNativeEngine.kt, a separate port of this same logic — kept in
// sync by hand, not shared code, so a change to the rules below needs the
// equivalent change made there too.
//
// The rule — a single speed threshold (speedThresholdKmh, 25 km/h default),
// used asymmetrically in each direction:
//
//   Cas 1 — départ : the INSTANT speed reaches the threshold, *provided*
//   speed has been continuously below it for the preceding confirmMinutes
//   (2 min default) — fires "leftParking" right away. No need to sustain
//   the high speed afterwards: a stop sign or light right after pulling
//   out doesn't delay or cancel this.
//
//   Cas 2 — arrivée : once the threshold has been reached at least once,
//   if it is then not reached again for confirmMinutes straight (speed can
//   wander anywhere below it meanwhile — slow traffic, maneuvering into a
//   spot, a dead stop, all the same) — fires "stoppedTooLong" ("as-tu
//   payé ?") exactly once, then stays silent (no point nagging someone
//   parked for hours at work) until either the threshold is reached again
//   (cas 1 cancels the whole cycle) or the caller supplies an ETA via
//   provideEta(), which goes dormant for (eta - confirmMinutes) minutes
//   before re-checking.
//
// Independent of whether a session is currently tracked — e.g. leaving a
// spot the app never saw you arrive at still warns you to check you've
// stopped paying ("leftUnconfirmed"). A "stoppedTooLong" first-time event
// starts tracking (for duration/history); "leftParking" ends it.
//
// The caller (js/app.js) injects how settings are read and how the
// "current session" is persisted,
// and receive events to update their own UI/storage/notifications.
//
// Requires js/geo.js to be loaded first (speedKmhBetween).

class ParkingEngine {
  /**
   * @param {() => Settings} getSettings - { speedThresholdKmh, confirmMinutes }
   * @param {() => Session|null} getCurrentSession
   * @param {(session: Session|null) => void} setCurrentSession
   * @param {() => MotionState|null} [getMotionState] - persists state across
   *   page reloads (real mobile browsers routinely reload a backgrounded
   *   tab, e.g. after the screen locks). Omit for a one-shot run (e.g. the
   *   simulator) where that doesn't apply.
   * @param {(state: MotionState) => void} [setMotionState]
   * @param {(event: object) => void} [onEvent] - see event types above/below.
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

  /** Clears all in-memory state — or restores it from storage, when a
   * previous run left some behind. */
  reset() {
    const saved = this.getMotionState();
    this.lastFix = saved?.lastFix ?? null; // { position, time } of the previous GPS reading
    this.currentTime = null; // most recent fix's timestamp — see _now()
    this.belowSinceTs = saved?.belowSinceTs ?? null; // start of the current continuous "below threshold" streak (null while at/above)
    this.lastAboveTs = saved?.lastAboveTs ?? null; // most recent moment at/above the threshold (null until it's happened at least once)
    this.cas2Phase = saved?.cas2Phase ?? "none"; // "none" | "awaiting" | "dormant"
    this.dormantUntilTs = saved?.dormantUntilTs ?? null; // when a provided ETA's dormancy ends
    this.alertPending = saved?.alertPending ?? false; // drives the status button's red/blue
  }

  /** Snapshots the fields a reload needs to resume exactly where it left off. */
  _persistMotionState() {
    this.setMotionState({
      lastFix: this.lastFix,
      belowSinceTs: this.belowSinceTs,
      lastAboveTs: this.lastAboveTs,
      cas2Phase: this.cas2Phase,
      dormantUntilTs: this.dormantUntilTs,
      alertPending: this.alertPending,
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

    if (speedKmh !== null) this._update(speedKmh, time);

    this.lastFix = { position, time };
    this._persistMotionState();
  }

  _update(speedKmh, now) {
    const settings = this.getSettings();
    const threshold = settings.speedThresholdKmh;
    const confirmMs = settings.confirmMinutes * 60000;
    const wasBelow = this.belowSinceTs !== null;

    if (speedKmh >= threshold) {
      if (wasBelow) {
        // The crossing instant: check cas 1's precondition right now, once.
        const belowDurationMs = now - this.belowSinceTs;
        if (belowDurationMs >= confirmMs) {
          const current = this.getCurrentSession();
          if (current) this.endSession(current, "auto-drive");
          else this.onEvent({ type: "leftUnconfirmed" }); // warn even with no tracked session
          this.alertPending = true;
          this.onEvent({ type: "leftParking", belowDurationMs });
        }
      }
      this.belowSinceTs = null;
      this.lastAboveTs = now;
      // Any resumption of real speed cancels the arrival cycle entirely —
      // a fresh departure/stop cycle starts clean from here.
      this.cas2Phase = "none";
      this.dormantUntilTs = null;
    } else {
      if (this.belowSinceTs === null) this.belowSinceTs = now;
      this._checkCas2(now, confirmMs);
    }

    this.onEvent({
      type: "speedUpdate",
      speedKmh,
      state: speedKmh >= threshold ? "above" : "below",
      belowSinceTs: this.belowSinceTs,
      lastAboveTs: this.lastAboveTs,
      confirmMs,
      cas2Phase: this.cas2Phase,
      dormantUntilTs: this.dormantUntilTs,
      alertPending: this.alertPending,
    });
  }

  _checkCas2(now, confirmMs) {
    if (this.cas2Phase === "dormant") {
      if (now < this.dormantUntilTs) return; // still asleep, nothing to do
      this.cas2Phase = "none"; // wake up and fall through to re-check below
    }

    if (this.cas2Phase === "none") {
      if (this.lastAboveTs !== null && now - this.lastAboveTs >= confirmMs) {
        this.cas2Phase = "awaiting";
        if (!this.getCurrentSession()) this.startSession("motion-auto");
        this.alertPending = true;
        this.onEvent({ type: "stoppedTooLong" });
      }
      return;
    }

    // cas2Phase === "awaiting": already notified once — stay silent until
    // cas 1 resets the cycle (driving off), acknowledgeAlert() clears it, or
    // provideEta() goes dormant.
  }

  /** The status button's tap action — silences the current alert (red →
   * blue) without ending the session or otherwise touching motion state;
   * départ/arrivée are still decided purely from GPS. */
  acknowledgeAlert() {
    this.alertPending = false;
    this._persistMotionState();
    this.onEvent({
      type: "speedUpdate",
      speedKmh: null,
      state: this.belowSinceTs !== null ? "below" : "above",
      belowSinceTs: this.belowSinceTs,
      lastAboveTs: this.lastAboveTs,
      confirmMs: this.getSettings().confirmMinutes * 60000,
      cas2Phase: this.cas2Phase,
      dormantUntilTs: this.dormantUntilTs,
      alertPending: this.alertPending,
    });
  }

  /**
   * Call when the user answers the "combien de minutes penses-tu encore
   * rouler ?" prompt (e.g. stuck in traffic). Goes dormant for
   * (etaMinutes - confirmMinutes), then re-checks automatically.
   */
  provideEta(etaMinutes) {
    const settings = this.getSettings();
    const now = this._now();
    const dormantMinutes = Math.max(0, etaMinutes - settings.confirmMinutes);
    this.dormantUntilTs = now + dormantMinutes * 60000;
    this.cas2Phase = "dormant";
    // Giving an ETA counts as acknowledging the current alert — stays blue
    // until dormancy ends and checkCas2() re-arms it (back to "awaiting").
    this.alertPending = false;
    if (dormantMinutes === 0) {
      // Already past the confirm window — re-check right away instead of
      // waiting for the next GPS fix.
      this._checkCas2(now, settings.confirmMinutes * 60000);
    } else {
      // Let the UI refresh immediately rather than waiting for the next GPS
      // fix (which may be a while, especially while genuinely stationary).
      this.onEvent({
        type: "speedUpdate",
        speedKmh: null,
        state: "below",
        belowSinceTs: this.belowSinceTs,
        lastAboveTs: this.lastAboveTs,
        confirmMs: settings.confirmMinutes * 60000,
        cas2Phase: this.cas2Phase,
        dormantUntilTs: this.dormantUntilTs,
        alertPending: this.alertPending,
      });
    }
    this._persistMotionState();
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
    // Ending a session always resolves the arrival cycle — otherwise a
    // manual "J'ai payé" stop (which bypasses _update's own reset, done
    // there only for the auto-drive path) leaves cas2Phase stuck on
    // "awaiting" with no session left to show for it. lastAboveTs=null
    // disarms the "none" phase too, so it won't instantly re-arm itself on
    // the very next fix.
    this.cas2Phase = "none";
    this.dormantUntilTs = null;
    this.lastAboveTs = null;
    this.alertPending = false;
    this._persistMotionState();
    this.onEvent({ type: "sessionEnded", record, reason });
    return record;
  }
}

if (typeof module !== "undefined") {
  module.exports = { ParkingEngine };
}
