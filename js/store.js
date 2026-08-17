// Local persistence layer (localStorage). No server, no accounts — everything
// stays on the device. Keeps the app fully usable offline.

const STORAGE_KEYS = {
  sessions: "parking.sessions.v2",
  currentSession: "parking.currentSession.v2",
  settings: "parking.settings.v2",
};

const DEFAULT_SETTINGS = {
  leaveThresholdMeters: 60, // distance from parked spot considered "left"
  confirmReadings: 2, // consecutive GPS readings past the threshold before auto-ending
  notificationsEnabled: true,
  watchAccuracy: "high", // "high" | "balanced"
  drivingSpeedKmh: 20, // sustained speed above this = "driving" (walking tops out ~7, cycling ~20)
  stoppedConfirmMinutes: 2, // minutes stationary after driving before considered "parked"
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
