// Scenario simulator: builds a synthetic GPS trip (drive/wait steps) and
// feeds it through the exact same ParkingEngine used by the real app
// (js/engine.js), on a virtual clock — no need to actually drive anywhere
// to see what the app would have done.
//
// Reads the real zones and settings (via Store) so results match what would
// really happen, but never touches the real current session or history —
// the engine here is wired to a throwaway in-memory session, not localStorage.

let stepSeq = 0;
let zones = [];

const PRESETS = [
  { label: "Personnalisé", lat: null, lon: null },
  { label: "Domicile (approx. Forest, Bruxelles)", lat: 50.8131, lon: 4.3247 },
];

document.addEventListener("DOMContentLoaded", init);

async function init() {
  await Store.seedIfEmpty();
  zones = Store.getZones();

  buildStartPresets();
  document.getElementById("startDatetime").value = defaultDatetimeLocal();
  document.getElementById("addDriveBtn").addEventListener("click", () => addStep("drive"));
  document.getElementById("addWaitBtn").addEventListener("click", () => addStep("wait"));
  document.getElementById("runBtn").addEventListener("click", runSimulation);
  document.getElementById("startPreset").addEventListener("change", applyStartPreset);

  // A sensible example scenario to start from: drive somewhere, wait, drive off.
  addStep("drive");
  addStep("wait");
  addStep("drive");
}

// ---------- Start point ----------
function buildStartPresets() {
  const sel = document.getElementById("startPreset");
  const all = [
    ...PRESETS,
    ...zones.map((z) => ({ label: `Zone : ${z.name}`, lat: centerOf(z)[0], lon: centerOf(z)[1] })),
  ];
  sel.innerHTML = all.map((p, i) => `<option value="${i}">${escapeHtml(p.label)}</option>`).join("");
  sel.dataset.options = JSON.stringify(all);
  sel.value = all.length > 1 ? 1 : 0;
  applyStartPreset();
}

function applyStartPreset() {
  const sel = document.getElementById("startPreset");
  const all = JSON.parse(sel.dataset.options);
  const p = all[Number(sel.value)];
  if (p.lat != null) {
    document.getElementById("startLat").value = p.lat;
    document.getElementById("startLon").value = p.lon;
  }
}

function centerOf(zone) {
  return zone.geometry.type === "circle" ? zone.geometry.center : zone.geometry.coordinates[0];
}

function defaultDatetimeLocal() {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------- Step rows ----------
function addStep(type) {
  const div = document.createElement("div");
  div.className = "step";
  div.dataset.type = type;
  div.id = `step_${stepSeq++}`;

  if (type === "drive") {
    const zoneOptions = zones.map((z) => `<option value="${z.id}">${escapeHtml(z.name)}</option>`).join("");
    div.innerHTML = `
      <button type="button" class="btn btn-ghost remove-step">✕</button>
      <div class="step-title">🚗 Rouler vers…</div>
      <label>Destination
        <select class="dest-select">
          <option value="">Point personnalisé (lat/lon)</option>
          ${zoneOptions}
        </select>
      </label>
      <div class="row-inline dest-custom">
        <label>Latitude<input type="number" class="dest-lat" step="0.0001" /></label>
        <label>Longitude<input type="number" class="dest-lon" step="0.0001" /></label>
      </div>
      <label>Vitesse (km/h)<input type="number" class="drive-speed" value="30" min="1" max="130" /></label>
    `;
    const destSelect = div.querySelector(".dest-select");
    const destCustom = div.querySelector(".dest-custom");
    const toggleCustom = () => destCustom.classList.toggle("hidden", !!destSelect.value);
    destSelect.addEventListener("change", toggleCustom);
    toggleCustom();
  } else {
    div.innerHTML = `
      <button type="button" class="btn btn-ghost remove-step">✕</button>
      <div class="step-title">⏸️ Rester à l'arrêt…</div>
      <label>Durée (minutes)<input type="number" class="wait-minutes" value="90" min="1" /></label>
    `;
  }

  div.querySelector(".remove-step").addEventListener("click", () => div.remove());
  document.getElementById("stepsList").appendChild(div);
}

function readSteps() {
  return [...document.querySelectorAll("#stepsList .step")].map((div) => {
    if (div.dataset.type === "drive") {
      const zoneId = div.querySelector(".dest-select").value || null;
      let lat, lon, label;
      if (zoneId) {
        const zone = zones.find((z) => z.id === zoneId);
        [lat, lon] = centerOf(zone);
        label = zone.name;
      } else {
        const latRaw = div.querySelector(".dest-lat").value;
        const lonRaw = div.querySelector(".dest-lon").value;
        // An empty field must fail validation below, not silently become 0,0
        // (Number("") is 0, not NaN — a blank "point personnalisé" would
        // otherwise simulate a real drive to the Gulf of Guinea).
        lat = latRaw.trim() === "" ? NaN : Number(latRaw);
        lon = lonRaw.trim() === "" ? NaN : Number(lonRaw);
        label = Number.isNaN(lat) || Number.isNaN(lon) ? "point incomplet" : `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
      }
      return { type: "drive", lat, lon, label, speedKmh: Number(div.querySelector(".drive-speed").value) };
    }
    return { type: "wait", minutes: Number(div.querySelector(".wait-minutes").value) };
  });
}

// ---------- Simulation ----------
function runSimulation() {
  const startLatRaw = document.getElementById("startLat").value;
  const startLonRaw = document.getElementById("startLon").value;
  const startLat = startLatRaw.trim() === "" ? NaN : Number(startLatRaw);
  const startLon = startLonRaw.trim() === "" ? NaN : Number(startLonRaw);
  const startDt = document.getElementById("startDatetime").value;
  if (!startDt || Number.isNaN(startLat) || Number.isNaN(startLon)) {
    alert("Merci de renseigner le point de départ (latitude, longitude) et l'heure de départ.");
    return;
  }
  const steps = readSteps();
  if (steps.some((s) => s.type === "drive" && (Number.isNaN(s.lat) || Number.isNaN(s.lon)))) {
    alert("Une étape \"Rouler vers…\" a une destination incomplète.");
    return;
  }

  const log = [];
  let simTime = new Date(startDt).getTime();
  let simPos = [startLat, startLon];
  let inMemorySession = null;
  const sessionRecords = [];
  let lastZoneStatusId; // undefined = not yet known; used to log zone transitions only

  const engine = new ParkingEngine({
    getZones: Store.getZones, // read-only — same zones as the real app
    getSettings: Store.getSettings, // read-only — same thresholds as the real app
    getCurrentSession: () => inMemorySession,
    setCurrentSession: (s) => {
      inMemorySession = s;
    },
    onEvent: (event) => {
      if (event.type === "sessionStarted") {
        const triggerLabel =
          event.trigger === "motion-auto" ? "automatique (conduite → arrêt détecté)"
          : event.trigger === "zone-banner" ? "manuel (bannière de zone)"
          : "manuel";
        log.push(
          `🟢 ${fmt(simTime)} — Suivi DÉMARRÉ (${triggerLabel})` +
            (event.zone ? ` — zone : ${event.zone.name} (${event.zone.tariff.perHour.toFixed(2)} €/h)` : " — hors zone connue, tarif par défaut")
        );
      }
      if (event.type === "sessionEnded") {
        const reasonLabel =
          event.reason === "auto-gps" ? "automatique — distance dépassée"
          : event.reason === "auto-drive" ? "automatique — redémarrage détecté"
          : "manuel";
        const mins = Math.round(event.record.durationMs / 60000);
        log.push(
          `🔴 ${fmt(simTime)} — Suivi TERMINÉ (${reasonLabel}) — durée ${mins} min — coût estimé ${event.record.estimatedCost.toFixed(2)} €`
        );
        sessionRecords.push(event.record);
      }
      if (event.type === "probableParkNoZone") {
        log.push(`🅿️ ${fmt(simTime)} — Arrêt après conduite détecté, mais hors zone payante connue : suivi non démarré automatiquement.`);
      }
      if (event.type === "zoneStatus") {
        const id = event.zone ? event.zone.id : null;
        if (id !== lastZoneStatusId) {
          log.push(
            event.zone
              ? `ℹ️ ${fmt(simTime)} — Entrée dans la zone payante "${event.zone.name}" (${event.zone.tariff.perHour.toFixed(2)} €/h)`
              : `ℹ️ ${fmt(simTime)} — Sortie de la zone payante`
          );
          lastZoneStatusId = id;
        }
      }
    },
  });

  log.push(`▶ ${fmt(simTime)} — Départ (${simPos[0].toFixed(4)}, ${simPos[1].toFixed(4)})`);
  engine.feedPosition(simPos, simTime, 0);

  steps.forEach((step) => {
    if (step.type === "drive") {
      simTime = simulateDrive(engine, log, simPos, [step.lat, step.lon], step.label, step.speedKmh, simTime);
      simPos = [step.lat, step.lon];
    } else {
      simTime = simulateWait(engine, simPos, step.minutes, simTime);
    }
  });

  if (inMemorySession) {
    const mins = Math.round((simTime - new Date(inMemorySession.startedAt).getTime()) / 60000);
    log.push(`⚠️ ${fmt(simTime)} — Fin du scénario avec un suivi encore ACTIF (${mins} min écoulées) — ajoutez une étape de conduite pour simuler le départ.`);
  }

  renderResults(log, sessionRecords, inMemorySession);
}

function simulateDrive(engine, log, from, to, label, speedKmh, startTime) {
  const distance = distanceMeters(from, to);
  const speedMps = speedKmh / 3.6;
  const totalSec = speedMps > 0 ? distance / speedMps : 0;
  const fixIntervalSec = 5;
  let simTime = startTime;

  log.push(`🚗 ${fmt(simTime)} — Conduite vers ${label} (${Math.round(distance)} m à ${speedKmh} km/h, ~${Math.round(totalSec / 60)} min)`);

  for (let t = fixIntervalSec; t < totalSec; t += fixIntervalSec) {
    const frac = t / totalSec;
    const pos = [from[0] + (to[0] - from[0]) * frac, from[1] + (to[1] - from[1]) * frac];
    simTime += fixIntervalSec * 1000;
    engine.feedPosition(pos, simTime, speedMps);
  }
  simTime += Math.max(0, totalSec % fixIntervalSec) * 1000;
  engine.feedPosition(to, simTime, speedMps);
  log.push(`📍 ${fmt(simTime)} — Arrivée (${to[0].toFixed(4)}, ${to[1].toFixed(4)})`);
  return simTime;
}

function simulateWait(engine, pos, minutes, startTime) {
  const fixIntervalSec = 30;
  const totalSec = minutes * 60;
  let simTime = startTime;
  for (let t = fixIntervalSec; t <= totalSec; t += fixIntervalSec) {
    simTime += fixIntervalSec * 1000;
    engine.feedPosition(pos, simTime, 0);
  }
  return simTime;
}

function fmt(ms) {
  return new Date(ms).toLocaleString("fr-FR", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ---------- Results ----------
function renderResults(log, sessionRecords, activeSession) {
  document.getElementById("resultsCard").classList.remove("hidden");
  document.getElementById("timelineLog").textContent = log.join("\n");

  const summary = document.getElementById("resultsSummary");
  summary.innerHTML = "";

  if (sessionRecords.length === 0 && !activeSession) {
    summary.innerHTML = '<p class="hint">Aucun suivi de stationnement ne s\'est déclenché pendant ce scénario.</p>';
  }

  sessionRecords.forEach((r) => {
    const div = document.createElement("div");
    div.className = "summary-item";
    const mins = Math.round(r.durationMs / 60000);
    div.innerHTML = `<strong>${escapeHtml(r.zoneName || "Zone inconnue")}</strong><br>
      ${mins} min · ${r.estimatedCost.toFixed(2)} € · démarré : ${escapeHtml(r.startTrigger)} · arrêté : ${escapeHtml(r.endReason)}`;
    summary.appendChild(div);
  });

  if (sessionRecords.length > 1) {
    const total = sessionRecords.reduce((s, r) => s + r.estimatedCost, 0);
    const totalDiv = document.createElement("p");
    totalDiv.className = "cost";
    totalDiv.textContent = `Total estimé : ${total.toFixed(2)} €`;
    summary.appendChild(totalDiv);
  }

  if (activeSession) {
    const div = document.createElement("div");
    div.className = "summary-item pending";
    div.innerHTML = `<strong>⏳ Suivi encore actif à la fin du scénario</strong><br>Ajoutez une étape "Rouler vers…" pour simuler le départ.`;
    summary.appendChild(div);
  }

  document.getElementById("resultsCard").scrollIntoView({ behavior: "smooth" });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}
