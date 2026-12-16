// Main controller: geolocation watch, UI wiring, persistence, notifications.
// All parking decision logic lives in js/engine.js and is shared verbatim
// with the scenario simulator (simulate.html) — this file only wires that
// engine to the DOM, localStorage and the Notification API.
//
// v1: no zones, no tariffs, no distance check — a single symmetric rule:
// speed continuously above/below a threshold for N minutes fires a warning
// ("as-tu payé ?" / "as-tu arrêté ton paiement ?"), independently of
// whether a session is currently tracked.

// Bumped on every deploy — shown on screen so you can confirm you're
// actually running the latest version (not a stale cached/installed copy).
const APP_VERSION = "build 10 · 2026-09-10";

const els = {};
let watchId = null;
let timerInterval = null;
let engine = null;

document.addEventListener("DOMContentLoaded", init);

async function init() {
  cacheEls();
  wireNav();
  wireHomeActions();
  wireSettingsTab();

  els.appVersion.textContent = APP_VERSION;
  loadSettingsIntoForm();
  renderHistory();

  engine = new ParkingEngine({
    getSettings: Store.getSettings,
    getCurrentSession: Store.getCurrentSession,
    setCurrentSession: Store.setCurrentSession,
    getMotionState: Store.getMotionState,
    setMotionState: Store.setMotionState,
    onEvent: handleEngineEvent,
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW registration failed", e));
  }

  updateNotifPermUI();
  if (els.requestNotifBtn) {
    els.requestNotifBtn.addEventListener("click", async () => {
      if ("Notification" in window) {
        await Notification.requestPermission();
        updateNotifPermUI();
      }
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") updateNotifPermUI();
  });

  const current = Store.getCurrentSession();
  if (current) {
    showParkedUI(current);
  }

  startGeolocationWatch();
}

function cacheEls() {
  [
    "statusBadge", "idlePanel", "startBtn", "parkedPanel", "elapsedTime",
    "stopBtn", "permissionsCard", "requestPermBtn",
    "notifPermCard", "requestNotifBtn", "notifDeniedCard", "debugInfo", "appVersion",
    "notifDiag", "testNotifBtn",
    "historyList", "historyTotal",
    "setDrivingSpeed", "setDrivingSpeedVal", "setStoppedSpeed", "setStoppedSpeedVal",
    "setConfirmMinutes", "setConfirmMinutesVal",
    "setNotif", "exportBtn", "resetBtn",
  ].forEach((id) => (els[id] = document.getElementById(id)));
}

// ---------- Navigation ----------
function wireNav() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
      document.getElementById(`view-${tab.dataset.view}`).classList.remove("hidden");
      if (tab.dataset.view === "history") renderHistory();
    });
  });
}

// ---------- Geolocation ----------
function startGeolocationWatch() {
  if (!("geolocation" in navigator)) {
    els.permissionsCard.classList.remove("hidden");
    els.permissionsCard.querySelector("p").textContent =
      "Ce navigateur ne supporte pas la géolocalisation.";
    return;
  }
  const settings = Store.getSettings();
  const options = {
    enableHighAccuracy: settings.watchAccuracy === "high",
    maximumAge: 5000,
    timeout: 15000,
  };
  watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, options);

  els.requestPermBtn.addEventListener("click", () => {
    navigator.geolocation.getCurrentPosition(() => els.permissionsCard.classList.add("hidden"), onPositionError);
  });
}

/** Shows the right notification-permission card (or none), and re-checks on tab focus
 * in case the user changed the browser/OS setting while the app was in the background. */
function updateNotifPermUI() {
  if (!("Notification" in window)) {
    els.notifPermCard?.classList.add("hidden");
    els.notifDeniedCard?.classList.add("hidden");
    return;
  }
  const perm = Notification.permission;
  els.notifPermCard.classList.toggle("hidden", perm !== "default" || !Store.getSettings().notificationsEnabled);
  els.notifDeniedCard.classList.toggle("hidden", perm !== "denied" || !Store.getSettings().notificationsEnabled);
}

function onPositionError(err) {
  if (err.code === err.PERMISSION_DENIED) {
    els.permissionsCard.classList.remove("hidden");
  }
  console.warn("Geolocation error", err);
}

let lastAccuracy = null;

function onPosition(pos) {
  els.permissionsCard.classList.add("hidden");
  const position = [pos.coords.latitude, pos.coords.longitude];
  const speedMps = typeof pos.coords.speed === "number" ? pos.coords.speed : null;
  lastAccuracy = typeof pos.coords.accuracy === "number" ? pos.coords.accuracy : null;
  engine.feedPosition(position, Date.now(), speedMps);
}

// ---------- Engine events -> UI/storage/notifications ----------
function handleEngineEvent(event) {
  switch (event.type) {
    case "sessionStarted":
      showParkedUI(event.session);
      notify("🅿️ Oh oh…", "As-tu bien pensé à payer ton stationnement ?");
      break;
    case "sessionEnded":
      Store.addSession(event.record);
      showIdleUI();
      renderHistory();
      notify("🚗 Oh oh…", "As-tu arrêté ton paiement ?");
      break;
    case "leftUnconfirmed":
      // You've been driving for the confirmation window with no tracked
      // session (e.g. the app never saw you arrive at this spot) — still
      // worth the reminder.
      notify("🚗 Oh oh…", "As-tu arrêté ton paiement ?");
      break;
    case "speedUpdate":
      updateDebugInfo(event);
      break;
    default:
      break;
  }
}

/** Live diagnostic line — speed, state, streak progress. Real-device GPS
 * behaves very differently from simulated/headless tests (missing speed
 * field, position jitter), so seeing this is the only practical way to
 * debug detection issues reported from an actual phone. */
function updateDebugInfo(event) {
  if (!els.debugInfo) return;
  const speedTxt = event.speedKmh === null ? "?" : event.speedKmh.toFixed(1);
  const stateLabel = event.state === "above" ? "conduite" : event.state === "below" ? "arrêté" : "zone tampon";
  const secLeft = Math.round((event.confirmMs - event.elapsedMs) / 1000);
  const progressTxt = event.state === "ambiguous" ? "" : secLeft > 0 ? ` · confirmation dans ${secLeft}s` : " · déjà confirmé";
  const accTxt = lastAccuracy !== null ? ` · précision GPS ±${Math.round(lastAccuracy)}m` : "";
  els.debugInfo.textContent = `${speedTxt} km/h · ${stateLabel}${progressTxt}${accTxt}`;
}

// ---------- Session lifecycle (UI-triggered) ----------
function wireHomeActions() {
  els.startBtn.addEventListener("click", () => engine.startSession("manual"));
  els.stopBtn.addEventListener("click", () => {
    const current = Store.getCurrentSession();
    if (current) engine.endSession(current, "manual");
  });
}

function showParkedUI(session) {
  els.idlePanel.classList.add("hidden");
  els.parkedPanel.classList.remove("hidden");
  els.statusBadge.textContent = "Stationné";
  els.statusBadge.classList.add("badge-parked");

  clearInterval(timerInterval);
  timerInterval = setInterval(() => updateElapsed(session), 1000);
  updateElapsed(session);
}

function updateElapsed(session) {
  const durationMs = Date.now() - new Date(session.startedAt).getTime();
  const totalSec = Math.floor(durationMs / 1000);
  const h = String(Math.floor(totalSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  els.elapsedTime.textContent = `${h}:${m}`;
}

function showIdleUI() {
  clearInterval(timerInterval);
  els.parkedPanel.classList.add("hidden");
  els.idlePanel.classList.remove("hidden");
  els.statusBadge.textContent = "Inactif";
  els.statusBadge.classList.remove("badge-parked");
}

// ---------- Notifications ----------

/**
 * Tries to show a notification and returns a human-readable trail of every
 * step attempted — used both for the real app's silent fire-and-forget
 * notify() and for the on-screen "Tester la notification" button in
 * Réglages, which is the only practical way to see *why* a notification
 * didn't appear on a device we can't otherwise inspect.
 */
async function attemptNotification(title, body) {
  const trail = [];
  const log = (msg) => trail.push(msg);

  log(`Notification" in window : ${"Notification" in window}`);
  if (!("Notification" in window)) {
    log("ARRÊT — ce navigateur n'a pas l'API Notification.");
    return trail;
  }

  log(`Notification.permission : ${Notification.permission}`);
  if (Notification.permission !== "granted") {
    log("ARRÊT — permission non accordée.");
    return trail;
  }

  const options = { body, icon: "icons/icon.svg" };
  log(`"serviceWorker" in navigator : ${"serviceWorker" in navigator}`);

  // Android Chrome throws "Illegal constructor" on `new Notification(...)` —
  // it requires going through a service worker registration instead. Try
  // that first (we already register one unconditionally), and fall back to
  // the plain constructor for platforms where that's what's needed instead.
  if ("serviceWorker" in navigator) {
    try {
      log("Attente de navigator.serviceWorker.ready…");
      const reg = await navigator.serviceWorker.ready;
      log(`SW prêt — scope=${reg.scope}, active=${!!reg.active}`);
      await reg.showNotification(title, options);
      log("reg.showNotification() : aucune erreur levée.");
      return trail;
    } catch (e) {
      log(`reg.showNotification() a échoué : ${e.name} — ${e.message}`);
    }
  }
  try {
    new Notification(title, options);
    log("new Notification() : aucune erreur levée.");
  } catch (e) {
    log(`new Notification() a échoué : ${e.name} — ${e.message}`);
  }
  return trail;
}

async function notify(title, body) {
  const settings = Store.getSettings();
  if (!settings.notificationsEnabled) return;
  const trail = await attemptNotification(title, body);
  console.log("notify() —", trail.join(" | "));
}

// ---------- History tab ----------
function renderHistory() {
  const sessions = Store.getSessions();
  els.historyList.innerHTML = "";
  if (sessions.length === 0) {
    els.historyList.innerHTML = '<p class="hint">Aucun stationnement terminé pour le moment.</p>';
    els.historyTotal.textContent = "";
    return;
  }
  els.historyTotal.textContent = `${sessions.length} stationnement(s) enregistré(s)`;

  sessions.forEach((s) => {
    const div = document.createElement("div");
    div.className = "list-item";
    const date = new Date(s.startedAt).toLocaleString("fr-FR");
    const mins = Math.round(s.durationMs / 60000);
    const startLabel = s.startTrigger === "motion-auto" ? "démarrage auto" : "démarrage manuel";
    const endLabel = s.endReason === "auto-drive" ? "arrêt auto (redémarrage)" : "arrêt manuel";
    div.innerHTML = `
      <div>
        <strong>${mins} min</strong>
        <div class="meta">${date} · ${startLabel} · ${endLabel}</div>
      </div>
    `;
    els.historyList.appendChild(div);
  });
}

// ---------- Settings tab ----------
function wireSettingsTab() {
  els.setDrivingSpeed.addEventListener("input", saveSettingsFromForm);
  els.setStoppedSpeed.addEventListener("input", saveSettingsFromForm);
  els.setConfirmMinutes.addEventListener("input", saveSettingsFromForm);
  els.setNotif.addEventListener("change", saveSettingsFromForm);

  els.testNotifBtn.addEventListener("click", async () => {
    els.notifDiag.textContent = "Test en cours…";
    const trail = await attemptNotification("🧪 Test", "Si vous voyez ceci, les notifications fonctionnent.");
    els.notifDiag.textContent = trail.join("\n");
  });

  els.exportBtn.addEventListener("click", () => {
    const data = Store.exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "parking-auto-export.json";
    a.click();
    URL.revokeObjectURL(url);
  });

  els.resetBtn.addEventListener("click", () => {
    if (confirm("Réinitialiser toutes les données locales (historique, réglages) ?")) {
      localStorage.clear();
      location.reload();
    }
  });
}

function loadSettingsIntoForm() {
  const s = Store.getSettings();
  els.setDrivingSpeed.value = s.drivingSpeedKmh;
  els.setDrivingSpeedVal.textContent = `${s.drivingSpeedKmh} km/h`;
  els.setStoppedSpeed.value = s.stoppedSpeedKmh;
  els.setStoppedSpeedVal.textContent = `${s.stoppedSpeedKmh} km/h`;
  els.setConfirmMinutes.value = s.confirmMinutes;
  els.setConfirmMinutesVal.textContent = `${s.confirmMinutes} min`;
  els.setNotif.checked = s.notificationsEnabled;
}

function saveSettingsFromForm() {
  const settings = {
    drivingSpeedKmh: Number(els.setDrivingSpeed.value),
    stoppedSpeedKmh: Number(els.setStoppedSpeed.value),
    confirmMinutes: Number(els.setConfirmMinutes.value),
    notificationsEnabled: els.setNotif.checked,
    watchAccuracy: "high",
  };
  Store.setSettings(settings);
  els.setDrivingSpeedVal.textContent = `${settings.drivingSpeedKmh} km/h`;
  els.setStoppedSpeedVal.textContent = `${settings.stoppedSpeedKmh} km/h`;
  els.setConfirmMinutesVal.textContent = `${settings.confirmMinutes} min`;
  updateNotifPermUI();
}
