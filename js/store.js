// Local persistence layer (localStorage). No server, no accounts — everything
// stays on the device. Keeps the app fully usable offline.

const STORAGE_KEYS = {
  zones: "parking.zones.v1",
  sessions: "parking.sessions.v1",
  currentSession: "parking.currentSession.v1",
  settings: "parking.settings.v1",
};

const DEFAULT_SETTINGS = {
  leaveThresholdMeters: 60, // distance from parked spot considered "left"
  confirmReadings: 2, // consecutive GPS readings past the threshold before auto-ending
  defaultTariffPerHour: 2.5, // used when no zone matched the parked position
  notificationsEnabled: true,
  watchAccuracy: "high", // "high" | "balanced"
  drivingSpeedKmh: 20, // sustained speed above this = "driving" (walking tops out ~7, cycling ~20)
  stoppedConfirmMinutes: 2, // minutes stationary after driving before considered "parked"
};

const Store = {
  getZones() {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.zones) || "[]");
  },
  setZones(zones) {
    localStorage.setItem(STORAGE_KEYS.zones, JSON.stringify(zones));
  },
  addZone(zone) {
    const zones = Store.getZones();
    zones.push(zone);
    Store.setZones(zones);
    return zone;
  },
  removeZone(id) {
    Store.setZones(Store.getZones().filter((z) => z.id !== id));
  },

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

  /** Seeds sample zones on first run only (never overwrites user data). */
  async seedIfEmpty() {
    if (Store.getZones().length > 0) return;
    try {
      const res = await fetch("data/zones-sample.json");
      const sample = await res.json();
      Store.setZones(sample);
    } catch (e) {
      console.warn("Could not load sample zones", e);
    }
  },

  exportAll() {
    return {
      zones: Store.getZones(),
      sessions: Store.getSessions(),
      settings: Store.getSettings(),
      exportedAt: new Date().toISOString(),
    };
  },
  importAll(data) {
    if (data.zones) Store.setZones(data.zones);
    if (data.settings) Store.setSettings(data.settings);
    if (data.sessions) localStorage.setItem(STORAGE_KEYS.sessions, JSON.stringify(data.sessions));
  },
};
