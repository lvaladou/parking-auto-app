// Main controller: geolocation watch, session lifecycle, zone alerts, UI wiring.

const els = {};
let watchId = null;
let lastPosition = null;
let overThresholdStreak = 0;
let dismissedZoneAlert = null; // zone id dismissed for current idle stretch
let timerInterval = null;

// ---------- Motion detection (GPS-speed based "driving" vs "parked") ----------
// No Bluetooth, no accelerometer — just consecutive GPS fixes. This is the only
// signal a PWA can rely on identically on iPhone and Android (see README).
const STOPPED_SPEED_KMH = 4; // below this, considered stationary (walking pace and below)
const MIN_DRIVING_SECONDS = 25; // sustained speed above threshold before we trust it as "driving"
let lastFix = null; // { position, time } of the previous GPS reading
let motionState = "unknown"; // "unknown" | "driving" | "stationary"
let drivingSinceTs = null;
let stoppedSinceTs = null;
let hasBeenDrivingConfirmed = false; // true once MIN_DRIVING_SECONDS of driving speed observed

document.addEventListener("DOMContentLoaded", init);

async function init() {
  cacheEls();
  wireNav();
  wireHomeActions();
  wireZonesTab();
  wireSettingsTab();

  await Store.seedIfEmpty();
  loadSettingsIntoForm();
  renderZonesList();
  renderHistory();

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
    "statusBadge", "zoneAlert", "zoneAlertText", "zoneAlertStart", "zoneAlertDismiss",
    "idlePanel", "startBtn", "parkedPanel", "elapsedTime", "matchedZoneText",
    "estimatedCost", "distanceInfo", "stopBtn", "permissionsCard", "requestPermBtn",
    "zonesList", "addZoneForm", "zoneName", "zoneCity", "zoneRadius", "zoneRadiusVal",
    "zoneTariff", "zoneFreeMin", "zoneDays", "zoneStart", "zoneEnd", "importFile",
    "historyList", "historyTotal",
    "setThreshold", "setThresholdVal", "setConfirm", "setConfirmVal",
    "setDrivingSpeed", "setDrivingSpeedVal", "setStoppedMinutes", "setStoppedMinutesVal",
    "setDefaultTariff", "setNotif", "exportBtn", "resetBtn",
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
      if (tab.dataset.view === "zones") renderZonesList();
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
  const now = Date.now();

  updateMotionState(pos, lastPosition, now);

  const current = Store.getCurrentSession();
  if (current) {
    checkLeaveCondition(current, lastPosition);
  } else {
    checkZoneEntry(lastPosition);
  }

  lastFix = { position: lastPosition, time: now };
}

/**
 * Updates the driving/stationary state machine from the latest GPS fix and,
 * on a confirmed "was driving, now stopped" transition, fires the probable-
 * parking event (auto-starts tracking if we're in a known paid zone).
 */
function updateMotionState(pos, position, now) {
  // Prefer the browser-reported speed (m/s) when available and plausible —
  // it's usually smoother than a two-fix estimate. Fall back to computing it
  // from the previous fix otherwise.
  let speedKmh = null;
  if (typeof pos.coords.speed === "number" && pos.coords.speed >= 0) {
    speedKmh = pos.coords.speed * 3.6;
  } else if (lastFix) {
    speedKmh = speedKmhBetween(lastFix, { position, time: now });
  }
  if (speedKmh === null) return; // not enough data yet

  const settings = Store.getSettings();

  if (speedKmh >= settings.drivingSpeedKmh) {
    if (motionState !== "driving") {
      motionState = "driving";
      drivingSinceTs = now;
    }
    stoppedSinceTs = null;
    if (!hasBeenDrivingConfirmed && now - drivingSinceTs >= MIN_DRIVING_SECONDS * 1000) {
      hasBeenDrivingConfirmed = true;
    }
    // Resuming driving is a strong, fast signal that an active session should end
    // (complements the distance-based check, which can lag with noisy GPS).
    const current = Store.getCurrentSession();
    if (current && hasBeenDrivingConfirmed) {
      endSession(current, "auto-drive");
    }
  } else if (speedKmh <= STOPPED_SPEED_KMH) {
    if (motionState !== "stationary") {
      motionState = "stationary";
      stoppedSinceTs = now;
    } else if (
      hasBeenDrivingConfirmed &&
      stoppedSinceTs &&
      now - stoppedSinceTs >= settings.stoppedConfirmMinutes * 60000 &&
      !Store.getCurrentSession()
    ) {
      handleProbableParkEvent(position);
      hasBeenDrivingConfirmed = false; // require a fresh driving phase before firing again
    }
  }
  // Speed between the two thresholds is ambiguous (traffic light, slow street) —
  // deliberately keep the current state (hysteresis) rather than flip-flopping.
}

/** Fired once when the driving→stopped transition completes. */
function handleProbableParkEvent(position) {
  const zones = Store.getZones();
  const now = new Date();
  const match = zones.find((z) => isInsideZone(position, z) && isZoneActiveNow(z, now));
  if (match) {
    startSession(match.id);
    notify("Stationnement détecté", `Suivi démarré automatiquement — ${match.name}`);
  }
  // Outside a known zone we can't guess a tariff, so we deliberately don't
  // auto-start: the manual "Je me gare ici" button on the home screen stays
  // the fallback there.
}

// ---------- Feature 2: detect entering a paid zone while idle ----------
function checkZoneEntry(position) {
  const zones = Store.getZones();
  const now = new Date();
  const match = zones.find(
    (z) => isInsideZone(position, z) && isZoneActiveNow(z, now) && z.id !== dismissedZoneAlert
  );

  if (match) {
    els.zoneAlertText.textContent = `Vous êtes dans une zone payante : ${match.name} — ${match.tariff.perHour.toFixed(2)} €/h.`;
    els.zoneAlert.classList.remove("hidden");
    els.zoneAlert.dataset.zoneId = match.id;
    notify("Zone de stationnement payant", `${match.name} — ${match.tariff.perHour.toFixed(2)} €/h`);
  } else {
    els.zoneAlert.classList.add("hidden");
  }
}

// ---------- Feature 1: detect leaving the parked spot ----------
function checkLeaveCondition(session, position) {
  const dist = distanceMeters(position, session.startPosition);
  const settings = Store.getSettings();
  els.distanceInfo.textContent = `Distance depuis la place : ${Math.round(dist)} m`;

  if (dist > settings.leaveThresholdMeters) {
    overThresholdStreak++;
    if (overThresholdStreak >= settings.confirmReadings) {
      endSession(session, "auto-gps");
    }
  } else {
    overThresholdStreak = 0;
  }
}

// ---------- Session lifecycle ----------
function wireHomeActions() {
  els.startBtn.addEventListener("click", () => startSession());
  els.stopBtn.addEventListener("click", () => {
    const current = Store.getCurrentSession();
    if (current) endSession(current, "manual");
  });
  els.zoneAlertStart.addEventListener("click", () => {
    const zoneId = els.zoneAlert.dataset.zoneId;
    startSession(zoneId);
    els.zoneAlert.classList.add("hidden");
  });
  els.zoneAlertDismiss.addEventListener("click", () => {
    dismissedZoneAlert = els.zoneAlert.dataset.zoneId;
    els.zoneAlert.classList.add("hidden");
  });
}

function startSession(zoneId = null) {
  if (!lastPosition) {
    alert("Position GPS non disponible pour le moment. Réessayez dans quelques secondes.");
    return;
  }
  const session = {
    id: `s_${Date.now()}`,
    startedAt: new Date().toISOString(),
    startPosition: lastPosition,
    zoneId: zoneId || matchZoneId(lastPosition),
  };
  Store.setCurrentSession(session);
  overThresholdStreak = 0;
  hasBeenDrivingConfirmed = false; // require a fresh driving phase before auto-ending
  showParkedUI(session);
}

function matchZoneId(position) {
  const zones = Store.getZones();
  const now = new Date();
  const match = zones.find((z) => isInsideZone(position, z) && isZoneActiveNow(z, now));
  return match ? match.id : null;
}

function endSession(session, reason) {
  const zones = Store.getZones();
  const zone = zones.find((z) => z.id === session.zoneId) || null;
  const durationMs = Date.now() - new Date(session.startedAt).getTime();
  const settings = Store.getSettings();
  const cost = zone
    ? estimateCost(zone, durationMs)
    : Math.round(((durationMs / 3600000) * settings.defaultTariffPerHour) * 100) / 100;

  const record = {
    ...session,
    endedAt: new Date().toISOString(),
    endReason: reason,
    durationMs,
    estimatedCost: cost,
    zoneName: zone ? zone.name : null,
  };
  Store.addSession(record);
  Store.setCurrentSession(null);
  overThresholdStreak = 0;
  dismissedZoneAlert = null;

  const mins = Math.round(durationMs / 60000);
  notify(
    "Stationnement terminé",
    `Durée : ${mins} min — Coût estimé : ${cost.toFixed(2)} €. N'oubliez pas de régler si ce n'est pas déjà fait.`
  );

  showIdleUI();
  renderHistory();
}

function showParkedUI(session) {
  els.idlePanel.classList.add("hidden");
  els.zoneAlert.classList.add("hidden");
  els.parkedPanel.classList.remove("hidden");
  els.statusBadge.textContent = "Stationné";
  els.statusBadge.classList.add("badge-parked");

  const zone = Store.getZones().find((z) => z.id === session.zoneId);
  els.matchedZoneText.textContent = zone ? `Zone : ${zone.name}` : "Zone inconnue (tarif par défaut appliqué)";

  clearInterval(timerInterval);
  timerInterval = setInterval(() => updateElapsed(session, zone), 1000);
  updateElapsed(session, zone);
}

function updateElapsed(session, zone) {
  const durationMs = Date.now() - new Date(session.startedAt).getTime();
  const totalSec = Math.floor(durationMs / 1000);
  const h = String(Math.floor(totalSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  els.elapsedTime.textContent = `${h}:${m}`;
  const settings = Store.getSettings();
  const cost = zone
    ? estimateCost(zone, durationMs)
    : Math.round(((durationMs / 3600000) * settings.defaultTariffPerHour) * 100) / 100;
  els.estimatedCost.textContent = `Coût estimé : ${cost.toFixed(2)} €`;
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

// ---------- Zones tab ----------
function wireZonesTab() {
  els.zoneRadius.addEventListener("input", () => {
    els.zoneRadiusVal.textContent = `${els.zoneRadius.value} m`;
  });

  els.addZoneForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!lastPosition) {
      alert("Position GPS non disponible pour le moment.");
      return;
    }
    const days = [...els.zoneDays.querySelectorAll("input:checked")].map((c) => Number(c.value));
    const zone = {
      id: `z_${Date.now()}`,
      name: els.zoneName.value.trim(),
      city: els.zoneCity.value.trim(),
      geometry: { type: "circle", center: lastPosition, radiusMeters: Number(els.zoneRadius.value) },
      schedule: [{ days, start: els.zoneStart.value, end: els.zoneEnd.value }],
      tariff: { currency: "EUR", perHour: Number(els.zoneTariff.value), freeMinutes: Number(els.zoneFreeMin.value) },
      source: "manual",
      lastUpdated: new Date().toISOString(),
    };
    Store.addZone(zone);
    els.addZoneForm.reset();
    els.zoneRadiusVal.textContent = "100 m";
    renderZonesList();
  });

  els.importFile.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const geojson = JSON.parse(text);
      const imported = importGeoJSON(geojson);
      if (imported.length === 0) {
        alert("Aucune zone exploitable trouvée dans ce fichier.");
        return;
      }
      const zones = Store.getZones().concat(imported);
      Store.setZones(zones);
      renderZonesList();
      alert(`${imported.length} zone(s) importée(s). Pensez à vérifier/ajuster les tarifs et horaires.`);
    } catch (err) {
      alert("Fichier invalide. Un GeoJSON (points ou polygones) est attendu.");
      console.error(err);
    } finally {
      els.importFile.value = "";
    }
  });
}

function importGeoJSON(geojson) {
  const features = geojson.type === "FeatureCollection" ? geojson.features : [geojson];
  const zones = [];
  features.forEach((f, i) => {
    const props = f.properties || {};
    const geom = f.geometry;
    if (!geom) return;
    let geometry = null;
    if (geom.type === "Point") {
      geometry = { type: "circle", center: [geom.coordinates[1], geom.coordinates[0]], radiusMeters: 60 };
    } else if (geom.type === "Polygon") {
      geometry = { type: "polygon", coordinates: geom.coordinates[0].map(([lon, lat]) => [lat, lon]) };
    } else {
      return;
    }
    zones.push({
      id: `import_${Date.now()}_${i}`,
      name: props.name || props.nom || `Zone importée ${i + 1}`,
      city: props.city || props.ville || "",
      geometry,
      schedule: [{ days: [1, 2, 3, 4, 5, 6], start: "09:00", end: "19:00" }],
      tariff: { currency: "EUR", perHour: Number(props.tarif_horaire || props.perHour) || 2.5, freeMinutes: 0 },
      source: "import",
      lastUpdated: new Date().toISOString(),
    });
  });
  return zones;
}

function renderZonesList() {
  const zones = Store.getZones();
  els.zonesList.innerHTML = "";
  if (zones.length === 0) {
    els.zonesList.innerHTML = '<p class="hint">Aucune zone enregistrée.</p>';
    return;
  }
  zones.forEach((z) => {
    const div = document.createElement("div");
    div.className = "list-item";
    const dist = lastPosition ? `${Math.round(distanceMeters(lastPosition, z.geometry.center || z.geometry.coordinates[0]))} m` : "—";
    div.innerHTML = `
      <div>
        <strong>${escapeHtml(z.name)}</strong>
        <div class="meta">${escapeHtml(z.city || "")} · ${z.tariff.perHour.toFixed(2)} €/h · à ${dist}</div>
      </div>
      <button class="btn btn-ghost" data-id="${z.id}">Suppr.</button>
    `;
    div.querySelector("button").addEventListener("click", () => {
      Store.removeZone(z.id);
      renderZonesList();
    });
    els.zonesList.appendChild(div);
  });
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
  const total = sessions.reduce((sum, s) => sum + (s.estimatedCost || 0), 0);
  els.historyTotal.textContent = `Total estimé : ${total.toFixed(2)} € sur ${sessions.length} stationnement(s)`;

  sessions.forEach((s) => {
    const div = document.createElement("div");
    div.className = "list-item";
    const date = new Date(s.startedAt).toLocaleString("fr-FR");
    const mins = Math.round(s.durationMs / 60000);
    const endLabel =
      s.endReason === "auto-gps" ? "arrêt auto (distance)"
      : s.endReason === "auto-drive" ? "arrêt auto (redémarrage)"
      : "arrêt manuel";
    div.innerHTML = `
      <div>
        <strong>${escapeHtml(s.zoneName || "Zone inconnue")}</strong>
        <div class="meta">${date} · ${mins} min · ${(s.estimatedCost || 0).toFixed(2)} € · ${endLabel}</div>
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
  els.setDefaultTariff.addEventListener("change", saveSettingsFromForm);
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
    if (confirm("Réinitialiser toutes les données locales (zones, historique, réglages) ?")) {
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
  els.setDefaultTariff.value = s.defaultTariffPerHour;
  els.setNotif.checked = s.notificationsEnabled;
}

function saveSettingsFromForm() {
  const settings = {
    leaveThresholdMeters: Number(els.setThreshold.value),
    confirmReadings: Number(els.setConfirm.value),
    drivingSpeedKmh: Number(els.setDrivingSpeed.value),
    stoppedConfirmMinutes: Number(els.setStoppedMinutes.value),
    defaultTariffPerHour: Number(els.setDefaultTariff.value),
    notificationsEnabled: els.setNotif.checked,
    watchAccuracy: "high",
  };
  Store.setSettings(settings);
  els.setThresholdVal.textContent = `${settings.leaveThresholdMeters} m`;
  els.setConfirmVal.textContent = settings.confirmReadings;
  els.setDrivingSpeedVal.textContent = `${settings.drivingSpeedKmh} km/h`;
  els.setStoppedMinutesVal.textContent = `${settings.stoppedConfirmMinutes} min`;
}

// ---------- Utils ----------
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}
