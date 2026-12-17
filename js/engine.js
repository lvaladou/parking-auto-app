// The parking decision engine — with ZERO dependency on the DOM,
// localStorage, or the Notification API. This is what makes the scenario
// simulator (simulate.html) trustworthy: it runs this exact same code, not
// a reimplementation that could quietly drift from the real app's behavior.
//
// The rule — a single speed threshold (speedThresholdKmh, 25 km/h default),
// used asymmetrically in each direction:
//
//   Cas 1 — départ : the INSTANT speed reaches the threshold, *provided*
//   speed has been continuously below it for the preceding confirmMinutes
//   (5 min default) — fires "leftParking" right away. No need to sustain
//   the high speed afterwards: a stop sign or light right after pulling
//   out doesn't delay or cancel this.
//
//   Cas 2 — arrivée : once the threshold has been reached at least once,
//   if it is then not reached again for confirmMinutes straight (speed can
//   wander anywhere below it meanwhile — slow traffic, maneuvering into a
//   spot, a dead stop, all the same) — fires "stoppedTooLong" ("as-tu
//   payé ?"). If ignored, it repeats every 30s (real time, so only while
//   the app is actually running — see js/app.js) until either the
//   threshold is reached again (cas 1 cancels the whole cycle) or the
//   caller supplies an ETA via provideEta(), which goes dormant for
//   (eta - confirmMinutes) minutes before re-checking.
//
// Independent of whether a session is currently tracked — e.g. leaving a
// spot the app never saw you arrive at still warns you to check you've
// stopped paying ("leftUnconfirmed"). A "stoppedTooLong" first-time event
// starts tracking (for duration/history); "leftParking" ends it.
//
// Callers (js/app.js for the real app, js/simulate.js for the simulator)
// inject how settings are read and how the "current session" is persisted,
// and receive events to update their own UI/storage/notifications.
//
// Requires js/geo.js to be loaded first (speedKmhBetween).

const NAG_INTERVAL_MS = 30000;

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
    this.lastPromptTs = saved?.lastPromptTs ?? null; // last time we fired/nagged "stoppedTooLong"
  }

  /** Snapshots the fields a reload needs to resume exactly where it left off. */
  _persistMotionState() {
    this.setMotionState({
      lastFix: this.lastFix,
      belowSinceTs: this.belowSinceTs,
      lastAboveTs: this.lastAboveTs,
      cas2Phase: this.cas2Phase,
      dormantUntilTs: this.dormantUntilTs,
      lastPromptTs: this.lastPromptTs,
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
          this.onEvent({ type: "leftParking", belowDurationMs });
        }
      }
      this.belowSinceTs = null;
      this.lastAboveTs = now;
      // Any resumption of real speed cancels the arrival cycle entirely —
      // a fresh departure/stop cycle starts clean from here.
      this.cas2Phase = "none";
      this.dormantUntilTs = null;
      this.lastPromptTs = null;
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
        this.lastPromptTs = now;
        if (!this.getCurrentSession()) this.startSession("motion-auto");
        this.onEvent({ type: "stoppedTooLong", firstTime: true });
      }
      return;
    }

    if (this.cas2Phase === "awaiting" && now - this.lastPromptTs >= NAG_INTERVAL_MS) {
      this.lastPromptTs = now;
      this.onEvent({ type: "stoppedTooLong", firstTime: false });
    }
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
    // "awaiting" and the engine nags every 30s forever with no session
    // left to show for it. lastAboveTs=null disarms the "none" phase too,
    // so it won't instantly re-arm itself on the very next fix.
    this.cas2Phase = "none";
    this.dormantUntilTs = null;
    this.lastPromptTs = null;
    this.lastAboveTs = null;
    this._persistMotionState();
    this.onEvent({ type: "sessionEnded", record, reason });
    return record;
  }
}

if (typeof module !== "undefined") {
  module.exports = { ParkingEngine };
}
