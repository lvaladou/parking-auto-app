// Scenario simulator: builds a synthetic GPS trip (drive/wait steps) and
// feeds it through the exact same ParkingEngine used by the real app
// (js/engine.js), on a virtual clock — no need to actually drive anywhere
// to see what the app would have done.
//
// v1: no zones, no tariffs — every confirmed stop after driving is assumed
// payant. Reads the real settings (via Store) so results match what would
// really happen, but never touches the real current session or history —
// the engine here is wired to a throwaway in-memory session, not localStorage.

let stepSeq = 0;

// Bruxelles uniquement pour l'instant. Coordonnées trouvées par recherche web
// (pas de géocodeur direct accessible depuis cette session) — précises au
// niveau de la rue, pas garanties au numéro exact.
const POINTS_OF_INTEREST = [
  { label: "Personnalisé", lat: null, lon: null },
  { label: "Avenue Brugmann 133, Forest", lat: 50.8129, lon: 4.3474 },
  { label: "Rue Général Capiaumont 20, Etterbeek", lat: 50.8315, lon: 4.3838 },
];

document.addEventListener("DOMContentLoaded", init);

async function init() {
  buildStartPresets();
  document.getElementById("startDatetime").value = defaultDatetimeLocal();
  document.getElementById("addDriveBtn").addEventListener("click", () => addStep("drive"));
  document.getElementById("addWaitBtn").addEventListener("click", () => addStep("wait"));
  document.getElementById("runBtn").addEventListener("click", runSimulation);
  document.getElementById("startPreset").addEventListener("change", applyStartPreset);

  // Exemple de départ : Brugmann -> Capiaumont, un arrêt, retour vers Brugmann,
  // puis un arrêt final — sans cette dernière étape, la simulation s'arrête
  // pile à l'arrivée et les 2 minutes de confirmation n'ont pas le temps de
  // s'écouler, donc le rappel "as-tu payé ?" du retour ne se déclenche pas.
  // (index 0 = Personnalisé, 1 = Brugmann, 2 = Capiaumont dans POINTS_OF_INTEREST)
  addStep("drive", "2", 30);
  addStep("wait", null, 90);
  addStep("drive", "1", 30);
  addStep("wait", null, 5);
}

// ---------- Start point ----------
function buildStartPresets() {
  const sel = document.getElementById("startPreset");
  sel.innerHTML = POINTS_OF_INTEREST.map((p, i) => `<option value="${i}">${escapeHtml(p.label)}</option>`).join("");
  sel.value = 1;
  applyStartPreset();
}

function applyStartPreset() {
  const sel = document.getElementById("startPreset");
  const p = POINTS_OF_INTEREST[Number(sel.value)];
  if (p.lat != null) {
    document.getElementById("startLat").value = p.lat;
    document.getElementById("startLon").value = p.lon;
  }
}

function defaultDatetimeLocal() {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------- Step rows ----------
function addStep(type, defaultDestIndex = null, defaultValue = null) {
  const div = document.createElement("div");
  div.className = "step";
  div.dataset.type = type;
  div.id = `step_${stepSeq++}`;

  if (type === "drive") {
    const options = POINTS_OF_INTEREST.map((p, i) => `<option value="${i}">${escapeHtml(p.label)}</option>`).join("");
    div.innerHTML = `
      <button type="button" class="btn btn-ghost remove-step">✕</button>
      <div class="step-title">🚗 Rouler vers…</div>
      <label>Destination
        <select class="dest-select">${options}</select>
      </label>
      <div class="row-inline dest-custom">
        <label>Latitude<input type="number" class="dest-lat" step="0.0001" /></label>
        <label>Longitude<input type="number" class="dest-lon" step="0.0001" /></label>
      </div>
      <label>Vitesse (km/h)<input type="number" class="drive-speed" value="${defaultValue || 30}" min="1" max="130" /></label>
    `;
    const destSelect = div.querySelector(".dest-select");
    const destCustom = div.querySelector(".dest-custom");
    if (defaultDestIndex !== null) destSelect.value = defaultDestIndex;
    const toggleCustom = () => destCustom.classList.toggle("hidden", POINTS_OF_INTEREST[Number(destSelect.value)].lat != null);
    destSelect.addEventListener("change", toggleCustom);
    toggleCustom();
  } else {
    div.innerHTML = `
      <button type="button" class="btn btn-ghost remove-step">✕</button>
      <div class="step-title">⏸️ Rester à l'arrêt…</div>
      <label>Durée (minutes)<input type="number" class="wait-minutes" value="${defaultValue || 90}" min="1" /></label>
    `;
  }

  div.querySelector(".remove-step").addEventListener("click", () => div.remove());
  document.getElementById("stepsList").appendChild(div);
}

function readSteps() {
  return [...document.querySelectorAll("#stepsList .step")].map((div) => {
    if (div.dataset.type === "drive") {
      const poi = POINTS_OF_INTEREST[Number(div.querySelector(".dest-select").value)];
      let lat, lon, label;
      if (poi && poi.lat != null) {
        lat = poi.lat;
        lon = poi.lon;
        label = poi.label;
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

  const engine = new ParkingEngine({
    getSettings: Store.getSettings, // read-only — same thresholds as the real app
    getCurrentSession: () => inMemorySession,
    setCurrentSession: (s) => {
      inMemorySession = s;
    },
    onEvent: (event) => {
      // Use the event's own timestamp (startedAt/endedAt), not the outer
      // `simTime` variable — simulateDrive/simulateWait each advance their
      // own local `simTime` while looping, so the outer one is stale here
      // (frozen at the current leg's start) until the function returns.
      if (event.type === "sessionStarted") {
        const triggerLabel = event.trigger === "motion-auto" ? "automatique (arrêt confirmé)" : "manuel";
        log.push(`🟢 ${fmt(new Date(event.session.startedAt).getTime())} — Suivi DÉMARRÉ (${triggerLabel})`);
        log.push(`   📱 "🅿️ Oh oh… — As-tu bien pensé à payer ton stationnement ?"`);
      }
      if (event.type === "sessionEnded") {
        const mins = Math.round(event.record.durationMs / 60000);
        log.push(`🔴 ${fmt(new Date(event.record.endedAt).getTime())} — Suivi TERMINÉ (redémarrage confirmé) — durée ${mins} min`);
        log.push(`   📱 "🚗 Oh oh… — As-tu arrêté ton paiement ?"`);
        sessionRecords.push(event.record);
      }
      if (event.type === "leftUnconfirmed") {
        log.push(`🟠 ${fmt(new Date(engine.currentTime).getTime())} — Redémarrage confirmé, mais aucun suivi n'était actif`);
        log.push(`   📱 "🚗 Oh oh… — As-tu arrêté ton paiement ?"`);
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
  // Speed is 0 at the arrival fix (you've stopped), not the driving speed —
  // otherwise the "below threshold" streak wouldn't start until the wait
  // step's first fix, adding a spurious ~30s of simulation-only lag.
  engine.feedPosition(to, simTime, 0);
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
    div.innerHTML = `<strong>${mins} min</strong><br>
      démarré : ${escapeHtml(r.startTrigger)} · arrêté : ${escapeHtml(r.endReason)}`;
    summary.appendChild(div);
  });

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
