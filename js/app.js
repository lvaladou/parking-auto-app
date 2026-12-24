// Main controller: geolocation watch, UI wiring, persistence, notifications.
// On the web/PWA path, parking decision logic lives in js/engine.js; this
// file only wires that engine to the DOM, localStorage and the Notification
// API. On native (Capacitor/Android), decisions are instead made by
// ParkingNativeEngine.kt running in the background service — see
// ParkingBgGeoPlugin.kt for the bridge.
//
// v2: single speed threshold, asymmetric rule — see js/engine.js for the
// exact "départ instantané / arrivée après N minutes sans reratteindre le
// seuil" logic, including the traffic-jam ETA/dormancy cycle.

// Bumped on every deploy — shown on screen so you can confirm you're
// actually running the latest version (not a stale cached/installed copy).
const APP_VERSION = "build 29 · 2026-12-24";

const els = {};
let watchId = null;
let timerInterval = null;
let engine = null;

// True inside the Capacitor native wrapper (native/), false in the plain PWA.
// Both share this exact file — only the location-source and notification
// backend differ; js/engine.js never needs to know which one is running.
function isNative() {
  return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
}

// ---------- Event log (merged into "Historique" — see renderHistory) ----------
function logEvent(message, ts) {
  Store.addLogEntry(message, ts);
  if (els.historyList && !document.getElementById("view-history").classList.contains("hidden")) renderHistory();
}

document.addEventListener("DOMContentLoaded", init);

async function init() {
  cacheEls();
  wireNav();
  wireHomeActions();
  wireSettingsTab();
  wireEtaPrompt();

  els.appVersion.textContent = APP_VERSION;
  loadSettingsIntoForm();
  renderHistory();
  logEvent(`App démarrée (${APP_VERSION}, ${isNative() ? "native" : "PWA"})`);
  els.clearLogBtn.addEventListener("click", () => {
    Store.clearLog();
    renderHistory();
  });

  engine = new ParkingEngine({
    getSettings: Store.getSettings,
    getCurrentSession: Store.getCurrentSession,
    setCurrentSession: Store.setCurrentSession,
    getMotionState: Store.getMotionState,
    setMotionState: Store.setMotionState,
    onEvent: handleEngineEvent,
  });

  if (!isNative() && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW registration failed", e));
  }

  updateNotifPermUI();
  if (els.requestNotifBtn) {
    els.requestNotifBtn.addEventListener("click", async () => {
      if (isNative()) {
        await window.Capacitor.Plugins.LocalNotifications.requestPermissions();
        updateNotifPermUI();
      } else if ("Notification" in window) {
        await Notification.requestPermission();
        updateNotifPermUI();
      }
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      updateNotifPermUI();
      syncNativeEvents();
    }
  });

  const current = Store.getCurrentSession();
  if (current) {
    showParkedUI(current);
  }

  wireMonitoringToggle();
  updateMonitoringUI();
  // Off by default (see DEFAULT_SETTINGS) — a fresh install, or an explicit
  // "vacances" stop, waits for you to press "Activer la surveillance"
  // rather than silently starting to track you.
  if (Store.getSettings().monitoringEnabled) startGeolocationWatch();
}

// ---------- Surveillance on/off (cas 1 & 2) ----------
function wireMonitoringToggle() {
  els.toggleMonitoringBtn.addEventListener("click", toggleMonitoring);
}

function updateMonitoringUI() {
  const enabled = Store.getSettings().monitoringEnabled;
  els.monitoringStatus.textContent = enabled ? "Activée" : "Désactivée";
  els.toggleMonitoringBtn.textContent = enabled ? "Désactiver la surveillance" : "Activer la surveillance";
}

async function toggleMonitoring() {
  const settings = Store.getSettings();
  const next = !settings.monitoringEnabled;
  Store.setSettings({ ...settings, monitoringEnabled: next });
  if (next) {
    logEvent("Surveillance activée");
    await startGeolocationWatch();
  } else {
    logEvent("Surveillance désactivée");
    if (isNative()) {
      await window.Capacitor.Plugins.ParkingBgGeo.stop();
    } else if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
  }
  updateMonitoringUI();
}

function cacheEls() {
  [
    "statusBadge", "idlePanel", "startBtn", "parkedPanel", "elapsedTime",
    "stopBtn", "permissionsCard", "requestPermBtn",
    "monitoringStatus", "toggleMonitoringBtn",
    "notifPermCard", "requestNotifBtn", "notifDeniedCard", "debugInfo", "appVersion",
    "notifDiag", "testNotifBtn",
    "etaPromptCard", "etaMinutesInput", "etaSubmitBtn",
    "historyList", "historyTotal", "clearLogBtn",
    "setSpeedThreshold", "setSpeedThresholdVal",
    "setConfirmMinutes", "setConfirmMinutesVal",
    "setNagInterval", "setNagIntervalVal",
    "setNotif", "exportBtn", "resetBtn",
  ].forEach((id) => (els[id] = document.getElementById(id)));
}

// ---------- Navigation ----------
const VIEW_ORDER = ["home", "history", "settings"];

function switchToView(viewName) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === viewName));
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  document.getElementById(`view-${viewName}`).classList.remove("hidden");
  if (viewName === "history") renderHistory();
}

function wireNav() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => switchToView(tab.dataset.view));
  });
  wireSwipeNav();
}

/** Swipe left/right anywhere on the page switches to the next/previous tab,
 * like a native app's tab carousel — left reveals what's to the right in
 * VIEW_ORDER, right reveals what's to the left. Skips gestures that start on
 * a range slider (dragging one is itself a horizontal gesture) and anything
 * too vertical or too short to be a deliberate swipe. */
function wireSwipeNav() {
  let startX = null;
  let startY = null;
  let skip = false;
  const THRESHOLD_PX = 60;

  document.body.addEventListener(
    "touchstart",
    (e) => {
      const t = e.touches[0];
      skip = e.target.tagName === "INPUT" && e.target.type === "range";
      startX = t.clientX;
      startY = t.clientY;
    },
    { passive: true }
  );

  document.body.addEventListener(
    "touchend",
    (e) => {
      if (skip || startX === null) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      startX = null;
      if (Math.abs(dx) < THRESHOLD_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      const current = VIEW_ORDER.indexOf(document.querySelector(".tab.active").dataset.view);
      const next = Math.max(0, Math.min(VIEW_ORDER.length - 1, current + (dx < 0 ? 1 : -1)));
      if (next !== current) switchToView(VIEW_ORDER[next]);
    },
    { passive: true }
  );
}

// ---------- Geolocation ----------
function startGeolocationWatch() {
  if (isNative()) {
    return startNativeLocationWatch();
  }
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

/** Native build only: uses the custom ParkingBgGeo plugin (foreground
 * service + FusedLocationProvider — see native/android/app/src/main/java/
 * com/lvaladou/parkingauto/LocationForegroundService.kt) instead of
 * navigator.geolocation, which Android throttles/suspends once the screen
 * locks or the app backgrounds — the actual root cause of the missed
 * departure/arrival alerts on the PWA. */
async function startNativeLocationWatch() {
  const ParkingBgGeo = window.Capacitor.Plugins.ParkingBgGeo;
  const perms = await ParkingBgGeo.requestPermissions();
  logEvent(`Permissions natives : position=${perms.location}, position en arrière-plan=${perms.backgroundLocation}, notifications=${perms.notifications}`);
  if (perms.location !== "granted") {
    els.permissionsCard.classList.remove("hidden");
    els.permissionsCard.querySelector("p").textContent =
      "Autorisez la localisation, puis « Toujours autoriser » dans les réglages Android, pour activer le suivi automatique.";
    els.requestPermBtn.onclick = async () => {
      const p = await ParkingBgGeo.requestPermissions();
      if (p.location === "granted") els.permissionsCard.classList.add("hidden");
    };
    return;
  }
  els.permissionsCard.classList.add("hidden");
  // Decisions (départ/arrivée) are made natively now — see ParkingNativeEngine.kt
  // — so the page only displays whatever the native side already decided.
  // This listener is purely cosmetic (the live debug line).
  ParkingBgGeo.addListener("location", (data) => {
    lastAccuracy = typeof data.accuracy === "number" ? data.accuracy : null;
    if (data.status) updateDebugInfo(data.status);
  });
  try {
    await ParkingBgGeo.start();
    logEvent("Service de suivi GPS démarré.");
    await ParkingBgGeo.updateSettings(Store.getSettings());
    await syncNativeEvents();
  } catch (e) {
    // Without this, a failed service start is completely silent — no
    // persistent tracking notification, no GPS fixes, no error anywhere.
    const msg = `Échec du démarrage du suivi GPS : ${e.message || e}`;
    if (els.debugInfo) els.debugInfo.textContent = msg;
    logEvent(msg);
  }
}

/** The actual detection logic runs inside LocationForegroundService (Kotlin)
 * now, independent of whether this page is open — see ParkingNativeEngine.kt.
 * This pulls in whatever it recorded (sessions, log lines, current session)
 * since the last time the app was open, so the UI/Historique/Journal catch
 * up instead of looking like nothing happened while you were away. */
let syncingNativeEvents = false;
async function syncNativeEvents() {
  // Guards against two near-simultaneous calls (e.g. the explicit call right
  // after ParkingBgGeo.start() racing a visibilitychange firing during app
  // startup) both draining before either one's result was applied, which
  // would double up sessions/journal entries in the UI.
  if (!isNative() || syncingNativeEvents) return;
  syncingNativeEvents = true;
  try {
    const { ParkingBgGeo } = window.Capacitor.Plugins;
    const result = await ParkingBgGeo.drainEvents();
    (result.events || []).forEach((e) => logEvent(e.message, e.ts));
    (result.sessions || []).forEach((s) => {
      Store.addSession(s);
    });
    if (result.sessions && result.sessions.length > 0) renderHistory();
    Store.setCurrentSession(result.currentSession || null);
    if (result.currentSession) showParkedUI(result.currentSession);
    else showIdleUI();
  } finally {
    syncingNativeEvents = false;
  }
}

/** Shows the right notification-permission card (or none), and re-checks on tab focus
 * in case the user changed the browser/OS setting while the app was in the background. */
async function updateNotifPermUI() {
  if (isNative()) {
    const perm = await window.Capacitor.Plugins.LocalNotifications.checkPermissions();
    const enabled = Store.getSettings().notificationsEnabled;
    els.notifPermCard?.classList.toggle("hidden", perm.display !== "prompt" || !enabled);
    els.notifDeniedCard?.classList.toggle("hidden", perm.display !== "denied" || !enabled);
    return;
  }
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
      // No notify() here — it always fires alongside the first
      // "stoppedTooLong" event, which handles the notification itself.
      logEvent(`Session démarrée (${event.trigger === "motion-auto" ? "détection auto" : "manuel"})`);
      showParkedUI(event.session);
      break;
    case "sessionEnded":
      // Likewise, "leftParking" (which always accompanies this when a
      // session was active) handles the notification — avoids firing twice.
      logEvent(`Session terminée (${Math.round(event.record.durationMs / 60000)} min, ${event.reason === "auto-drive" ? "redémarrage auto" : "manuel"})`);
      Store.addSession(event.record);
      showIdleUI();
      renderHistory();
      break;
    case "leftParking":
      // Cas 1 — départ : fires once, right at the instant speed crosses
      // back above the threshold after a confirmed stop.
      logEvent(`Départ détecté (arrêté depuis ${Math.round(event.belowDurationMs / 60000)} min) — notification "as-tu arrêté ton paiement ?"`);
      els.etaPromptCard.classList.add("hidden");
      notify("🚗 Oh oh…", "As-tu arrêté ton paiement ?");
      break;
    case "leftUnconfirmed":
      // Same crossing, but no session had been tracked — e.g. the app
      // never saw you arrive at this spot. Still worth the reminder (the
      // notify() call itself lives on "leftParking", which always fires
      // alongside this one — nothing to do here beyond hiding the prompt).
      els.etaPromptCard.classList.add("hidden");
      break;
    case "stoppedTooLong":
      // Cas 2 — arrivée : fires once the threshold hasn't been reached for
      // the confirm window, then stays silent until the next departure or
      // an ETA answer.
      logEvent('Arrêt prolongé détecté — notification "as-tu payé ton stationnement ?"');
      els.etaPromptCard.classList.remove("hidden");
      notify("🅿️ Oh oh…", "As-tu bien pensé à payer ton stationnement ?");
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
  const accTxt = lastAccuracy !== null ? ` · précision GPS ±${Math.round(lastAccuracy)}m` : "";

  if (event.state === "above") {
    els.debugInfo.textContent = `${speedTxt} km/h · conduite${accTxt}`;
    return;
  }

  // "below": what we show depends on the cas-2 phase.
  if (event.cas2Phase === "dormant") {
    const secLeft = Math.max(0, Math.round((event.dormantUntilTs - Date.now()) / 1000));
    els.debugInfo.textContent = `${speedTxt} km/h · arrêté · en dormance (${secLeft}s)${accTxt}`;
  } else if (event.cas2Phase === "awaiting") {
    els.debugInfo.textContent = `${speedTxt} km/h · arrêté · en attente de réponse${accTxt}`;
  } else if (event.lastAboveTs === null) {
    els.debugInfo.textContent = `${speedTxt} km/h · arrêté (jamais confirmé en conduite)${accTxt}`;
  } else {
    const secLeft = Math.max(0, Math.round((event.confirmMs - (Date.now() - event.lastAboveTs)) / 1000));
    els.debugInfo.textContent = `${speedTxt} km/h · arrêté · alerte dans ${secLeft}s${accTxt}`;
  }
}

// ---------- Session lifecycle (UI-triggered) ----------
// Native: delegates to ParkingNativeEngine (the Kotlin service owns session
// state there) instead of the local JS engine instance, which the native
// build no longer feeds live positions to — see startNativeLocationWatch.
function wireHomeActions() {
  els.startBtn.addEventListener("click", async () => {
    if (isNative()) {
      const { session } = await window.Capacitor.Plugins.ParkingBgGeo.startManualSession();
      if (session) {
        Store.setCurrentSession(session);
        showParkedUI(session);
        logEvent("Session démarrée (manuel)");
      }
      return;
    }
    engine.startSession("manual");
  });
  els.stopBtn.addEventListener("click", async () => {
    if (isNative()) {
      const { record } = await window.Capacitor.Plugins.ParkingBgGeo.endManualSession();
      if (record) {
        Store.addSession(record);
        Store.setCurrentSession(null);
        showIdleUI();
        renderHistory();
        logEvent(`Session terminée (${Math.round(record.durationMs / 60000)} min, manuel)`);
      }
      return;
    }
    const current = Store.getCurrentSession();
    if (current) engine.endSession(current, "manual");
  });
}

function wireEtaPrompt() {
  els.etaSubmitBtn.addEventListener("click", async () => {
    const minutes = Number(els.etaMinutesInput.value);
    if (!Number.isFinite(minutes) || minutes < 0) return;
    if (isNative()) {
      await window.Capacitor.Plugins.ParkingBgGeo.provideEta({ minutes });
    } else {
      engine.provideEta(minutes);
    }
    els.etaPromptCard.classList.add("hidden");
    els.etaMinutesInput.value = "";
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
  els.statusBadge.textContent = "Non stationné";
  els.statusBadge.classList.remove("badge-parked");
  els.etaPromptCard.classList.add("hidden");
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
  if (isNative()) return attemptNativeNotification(title, body);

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

/** Native build only: @capacitor/local-notifications fires reliably here
 * because our own foreground service keeps the app process alive — none of
 * the Android Chrome quirks (Illegal constructor, per-site channel, "Possible
 * spam" grouping) that plagued the PWA apply to a native app's own notifs. */
async function attemptNativeNotification(title, body) {
  const trail = [];
  try {
    const { LocalNotifications } = window.Capacitor.Plugins;
    let perm = await LocalNotifications.checkPermissions();
    trail.push(`LocalNotifications.checkPermissions() : ${perm.display}`);
    if (perm.display !== "granted") {
      perm = await LocalNotifications.requestPermissions();
      trail.push(`requestPermissions() -> ${perm.display}`);
    }
    if (perm.display !== "granted") {
      trail.push("ARRÊT — permission non accordée.");
      return trail;
    }
    await LocalNotifications.schedule({
      notifications: [{ id: Date.now() % 2147483647, title, body }],
    });
    trail.push("LocalNotifications.schedule() : aucune erreur levée.");
  } catch (e) {
    trail.push(`LocalNotifications a échoué : ${e.message || e}`);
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
// Merges completed parking sessions and the raw event log into one
// chronological feed — easier to reconstruct what actually happened on a
// trip than cross-referencing two separate lists (sessions sorted by
// endedAt so they interleave correctly with log entries around them).
function renderHistory() {
  const sessions = Store.getSessions();
  const log = Store.getLog();
  els.historyTotal.textContent = sessions.length > 0 ? `${sessions.length} stationnement(s) enregistré(s)` : "";

  const items = [
    ...sessions.map((s) => ({ ts: s.endedAt, session: s })),
    ...log.map((e) => ({ ts: e.ts, message: e.message })),
  ].sort((a, b) => new Date(b.ts) - new Date(a.ts));

  if (items.length === 0) {
    els.historyList.innerHTML = '<p class="hint">Rien pour le moment.</p>';
    return;
  }

  const fmt = (ts) =>
    new Date(ts).toLocaleString("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

  els.historyList.innerHTML = items
    .map((item) => {
      if (item.session) {
        const s = item.session;
        const mins = Math.round(s.durationMs / 60000);
        const startLabel = s.startTrigger === "motion-auto" ? "démarrage auto" : "démarrage manuel";
        const endLabel = s.endReason === "auto-drive" ? "arrêt auto (redémarrage)" : "arrêt manuel";
        return `<div class="list-item session">
          <div>
            <strong>🅿️ ${mins} min</strong>
            <div class="meta">${fmt(item.ts)} · ${startLabel} · ${endLabel}</div>
          </div>
        </div>`;
      }
      return `<div class="list-item log mono"><div class="meta">${fmt(item.ts)}</div><div>${item.message}</div></div>`;
    })
    .join("");
}

// ---------- Settings tab ----------
function wireSettingsTab() {
  els.setSpeedThreshold.addEventListener("input", saveSettingsFromForm);
  els.setConfirmMinutes.addEventListener("input", saveSettingsFromForm);
  els.setNagInterval.addEventListener("input", saveSettingsFromForm);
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
  els.setSpeedThreshold.value = s.speedThresholdKmh;
  els.setSpeedThresholdVal.textContent = `${s.speedThresholdKmh} km/h`;
  els.setConfirmMinutes.value = s.confirmMinutes;
  els.setConfirmMinutesVal.textContent = `${s.confirmMinutes} min`;
  els.setNagInterval.value = s.nagIntervalSeconds;
  els.setNagIntervalVal.textContent = `${s.nagIntervalSeconds} s`;
  els.setNotif.checked = s.notificationsEnabled;
}

function saveSettingsFromForm() {
  // Merge onto the existing settings rather than rebuilding from scratch —
  // otherwise any field this form doesn't know about (e.g. monitoringEnabled)
  // would silently get dropped back to its default on the next read.
  const settings = {
    ...Store.getSettings(),
    speedThresholdKmh: Number(els.setSpeedThreshold.value),
    confirmMinutes: Number(els.setConfirmMinutes.value),
    nagIntervalSeconds: Number(els.setNagInterval.value),
    notificationsEnabled: els.setNotif.checked,
    watchAccuracy: "high",
  };
  Store.setSettings(settings);
  els.setSpeedThresholdVal.textContent = `${settings.speedThresholdKmh} km/h`;
  els.setConfirmMinutesVal.textContent = `${settings.confirmMinutes} min`;
  els.setNagIntervalVal.textContent = `${settings.nagIntervalSeconds} s`;
  updateNotifPermUI();
  if (isNative()) window.Capacitor.Plugins.ParkingBgGeo.updateSettings(settings);
}
