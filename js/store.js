// Local persistence layer (localStorage). No server, no accounts — everything
// stays on the device. Keeps the app fully usable offline.

const STORAGE_KEYS = {
  sessions: "parking.sessions.v4",
  currentSession: "parking.currentSession.v4",
  settings: "parking.settings.v4",
  motionState: "parking.motionState.v1",
};

const DEFAULT_SETTINGS = {
  notificationsEnabled: true,
  watchAccuracy: "high", // "high" | "balanced"
  drivingSpeedKmh: 20, // sustained speed above this = "driving"
  stoppedSpeedKmh: 5, // sustained speed below this = "stopped" (walking pace and below)
  confirmMinutes: 2, // minutes continuously above/below its threshold before firing an alert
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
