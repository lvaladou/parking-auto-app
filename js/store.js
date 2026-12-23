// Local persistence layer (localStorage). No server, no accounts — everything
// stays on the device. Keeps the app fully usable offline.

const STORAGE_KEYS = {
  sessions: "parking.sessions.v4",
  currentSession: "parking.currentSession.v4",
  settings: "parking.settings.v5",
  motionState: "parking.motionState.v3",
  eventLog: "parking.eventLog.v1",
};

const EVENT_LOG_MAX_ENTRIES = 300;

const DEFAULT_SETTINGS = {
  notificationsEnabled: true,
  watchAccuracy: "high", // "high" | "balanced"
  speedThresholdKmh: 25, // single threshold used both ways (see js/engine.js for the asymmetric rule)
  confirmMinutes: 2, // minutes below/since the threshold before firing an alert
  nagIntervalSeconds: 60, // how often cas 4 (arrivée) re-notifies until confirmed
  // Off by default — a fresh install (or an explicit "vacances" stop) must
  // be explicitly re-armed; it then keeps running across ordinary app
  // restarts/reboots without asking again, until turned off or reinstalled.
  monitoringEnabled: false,
};

const Store = {
  getSessions() {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.sessions) || "[]");
  },
  addSession(session) {
    const sessions = Store.getSessions();
    sessions.unshift(session);
    localStorage.setItem(STORAGE_KEYS.sessions, JSON.stringify(sessions));
  },

  getCurrentSession() {
    const raw = localStorage.getItem(STORAGE_KEYS.currentSession);
    return raw ? JSON.parse(raw) : null;
  },
  setCurrentSession(session) {
    if (session) {
      localStorage.setItem(STORAGE_KEYS.currentSession, JSON.stringify(session));
    } else {
      localStorage.removeItem(STORAGE_KEYS.currentSession);
    }
  },

  getSettings() {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(STORAGE_KEYS.settings) || "{}") };
  },
  setSettings(settings) {
    localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(settings));
  },

  /** The engine's above/below-threshold streak progress — persisted so a
   * page reload (common on mobile: screen lock, backgrounded tab eviction)
   * resumes the confirmation countdown instead of silently restarting it. */
  getMotionState() {
    const raw = localStorage.getItem(STORAGE_KEYS.motionState);
    return raw ? JSON.parse(raw) : null;
  },
  setMotionState(state) {
    localStorage.setItem(STORAGE_KEYS.motionState, JSON.stringify(state));
  },

  /** A rolling log of what the app actually did — lets you (or whoever's
   * debugging) see what happened on a real drive after the fact, without
   * needing adb/logcat access to the phone. */
  getLog() {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.eventLog) || "[]");
  },
  addLogEntry(message, ts) {
    const log = Store.getLog();
    log.push({ ts: ts || new Date().toISOString(), message });
    while (log.length > EVENT_LOG_MAX_ENTRIES) log.shift();
    localStorage.setItem(STORAGE_KEYS.eventLog, JSON.stringify(log));
  },
  clearLog() {
    localStorage.removeItem(STORAGE_KEYS.eventLog);
  },

  exportAll() {
    return {
      sessions: Store.getSessions(),
      settings: Store.getSettings(),
      exportedAt: new Date().toISOString(),
    };
  },
  importAll(data) {
    if (data.settings) Store.setSettings(data.settings);
    if (data.sessions) localStorage.setItem(STORAGE_KEYS.sessions, JSON.stringify(data.sessions));
  },
};
