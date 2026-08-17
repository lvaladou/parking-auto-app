// Main controller: geolocation watch, UI wiring, persistence, notifications.
// All parking decision logic (driving/stationary detection, session
// start/end) lives in js/engine.js and is shared verbatim with the
// scenario simulator (simulate.html) — this file only wires that engine to
// the DOM, localStorage and the Notification API.
//
// v1: no zones, no tariffs — every confirmed stop after driving is assumed
// payant, and sessions track duration only.

const els = {};
let watchId = null;
let lastPosition = null;
let timerInterval = null;
let engine = null;

document.addEventListener("DOMContentLoaded", init);

async function init() {
  cacheEls();
  wireNav();
  wireHomeActions();
  wireSettingsTab();

  loadSettingsIntoForm();
  renderHistory();

  engine = new ParkingEngine({
    getSettings: Store.getSettings,
    getCurrentSession: Store.getCurrentSession,
    setCurrentSession: Store.setCurrentSession,
    onEvent: handleEngineEvent,
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW registration failed", e));
  }

  const current = Store.getCurrentSession();
  if (current) {
    showParkedUI(current);
  }

  startGeolocationWatch();
}

function cacheEls() {
  [
    "statusBadge", "idlePanel", "startBtn", "parkedPanel", "elapsedTime",
    "distanceInfo", "stopBtn", "permissionsCard", "requestPermBtn",
    "historyList", "historyTotal",
    "setThreshold", "setThresholdVal", "setConfirm", "setConfirmVal",
    "setDrivingSpeed", "setDrivingSpeedVal", "setStoppedMinutes", "setStoppedMinutesVal",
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

  if ("Notification" in window && Notification.permission === "default") {
    // Ask lazily on first user interaction rather than on load.
    document.body.addEventListener("click", requestNotifPermOnce, { once: true });
  }
}

function requestNotifPermOnce() {
  if (Store.getSettings().notificationsEnabled) Notification.requestPermission();
}

function onPositionError(err) {
  if (err.code === err.PERMISSION_DENIED) {
    els.permissionsCard.classList.remove("hidden");
  }
  console.warn("Geolocation error", err);
}

function onPosition(pos) {
  els.permissionsCard.classList.add("hidden");
  lastPosition = [pos.coords.latitude, pos.coords.longitude];
  const speedMps = typeof pos.coords.speed === "number" ? pos.coords.speed : null;
  engine.feedPosition(lastPosition, Date.now(), speedMps);
}

// ---------- Engine events -> UI/storage/notifications ----------
function handleEngineEvent(event) {
  switch (event.type) {
    case "distance":
      els.distanceInfo.textContent = `Distance depuis la place : ${Math.round(event.meters)} m`;
      break;
    case "sessionStarted":
      showParkedUI(event.session);
      if (event.trigger === "motion-auto") {
        notify("Stationnement détecté", "Suivi démarré automatiquement.");
      }
      break;
    case "sessionEnded": {
      Store.addSession(event.record);
      showIdleUI();
      renderHistory();
      const mins = Math.round(event.record.durationMs / 60000);
      notify("Stationnement terminé", `Durée : ${mins} min. N'oubliez pas de régler si ce n'est pas déjà fait.`);
      break;
    }
    default:
      break;
  }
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
function notify(title, body) {
  const settings = Store.getSettings();
  if (!settings.notificationsEnabled) return;
  if ("Notification" in window && Notification.permission === "granted") {
    new Notification(title, { body, icon: "icons/icon.svg" });
  }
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
    const endLabel =
      s.endReason === "auto-gps" ? "arrêt auto (distance)"
      : s.endReason === "auto-drive" ? "arrêt auto (redémarrage)"
      : "arrêt manuel";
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
  els.setThreshold.addEventListener("input", saveSettingsFromForm);
  els.setConfirm.addEventListener("input", saveSettingsFromForm);
  els.setDrivingSpeed.addEventListener("input", saveSettingsFromForm);
  els.setStoppedMinutes.addEventListener("input", saveSettingsFromForm);
  els.setNotif.addEventListener("change", saveSettingsFromForm);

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
  els.setThreshold.value = s.leaveThresholdMeters;
  els.setThresholdVal.textContent = `${s.leaveThresholdMeters} m`;
  els.setConfirm.value = s.confirmReadings;
  els.setConfirmVal.textContent = s.confirmReadings;
  els.setDrivingSpeed.value = s.drivingSpeedKmh;
  els.setDrivingSpeedVal.textContent = `${s.drivingSpeedKmh} km/h`;
  els.setStoppedMinutes.value = s.stoppedConfirmMinutes;
  els.setStoppedMinutesVal.textContent = `${s.stoppedConfirmMinutes} min`;
  els.setNotif.checked = s.notificationsEnabled;
}

function saveSettingsFromForm() {
  const settings = {
    leaveThresholdMeters: Number(els.setThreshold.value),
    confirmReadings: Number(els.setConfirm.value),
    drivingSpeedKmh: Number(els.setDrivingSpeed.value),
    stoppedConfirmMinutes: Number(els.setStoppedMinutes.value),
    notificationsEnabled: els.setNotif.checked,
    watchAccuracy: "high",
  };
  Store.setSettings(settings);
  els.setThresholdVal.textContent = `${settings.leaveThresholdMeters} m`;
  els.setConfirmVal.textContent = settings.confirmReadings;
  els.setDrivingSpeedVal.textContent = `${settings.drivingSpeedKmh} km/h`;
  els.setStoppedMinutesVal.textContent = `${settings.stoppedConfirmMinutes} min`;
}
