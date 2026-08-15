// Geo utilities: distance calculation and zone containment tests.
// No external dependencies — everything needed to run fully offline.

const EARTH_RADIUS_M = 6371000;

/** Haversine distance in meters between two [lat, lon] points. */
function distanceMeters(a, b) {
  const [lat1, lon1] = a;
  const [lat2, lon2] = b;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Ray-casting point-in-polygon test. polygon = [[lat,lon], ...]. */
function pointInPolygon(point, polygon) {
  const [py, px] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [yi, xi] = polygon[i];
    const [yj, xj] = polygon[j];
    const intersects =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Returns true if `point` ([lat,lon]) is inside the given zone geometry. */
function isInsideZone(point, zone) {
  if (zone.geometry.type === "circle") {
    return distanceMeters(point, zone.geometry.center) <= zone.geometry.radiusMeters;
  }
  if (zone.geometry.type === "polygon") {
    return pointInPolygon(point, zone.geometry.coordinates);
  }
  return false;
}

/** Checks whether `zone` is currently within its paying schedule at `date`. */
function isZoneActiveNow(zone, date = new Date()) {
  if (!zone.schedule || zone.schedule.length === 0) return true; // always payant
  const day = date.getDay(); // 0=Sun..6=Sat
  const minutes = date.getHours() * 60 + date.getMinutes();
  return zone.schedule.some((slot) => {
    if (!slot.days.includes(day)) return false;
    const [sh, sm] = slot.start.split(":").map(Number);
    const [eh, em] = slot.end.split(":").map(Number);
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    return minutes >= startMin && minutes <= endMin;
  });
}

/** Estimated cost in currency units for a duration (ms) under a zone tariff. */
function estimateCost(zone, durationMs) {
  const minutes = durationMs / 60000;
  const tariff = zone?.tariff || { perHour: 0, freeMinutes: 0 };
  const billableMinutes = Math.max(0, minutes - (tariff.freeMinutes || 0));
  const cost = (billableMinutes / 60) * (tariff.perHour || 0);
  return Math.round(cost * 100) / 100;
}

/**
 * Speed in km/h between two GPS fixes `{ position: [lat, lon], time: <ms epoch> }`.
 * Used to infer "driving" vs "stationary" without any Bluetooth/motion sensor —
 * plain GPS deltas, which is the only signal a PWA can rely on on every platform.
 * Returns null when the elapsed time is too small to give a meaningful reading
 * (avoids division-by-near-zero spikes from back-to-back GPS callbacks).
 */
function speedKmhBetween(prev, curr) {
  const elapsedSec = (curr.time - prev.time) / 1000;
  if (elapsedSec < 1) return null;
  const meters = distanceMeters(prev.position, curr.position);
  return (meters / elapsedSec) * 3.6;
}

if (typeof module !== "undefined") {
  module.exports = {
    distanceMeters,
    pointInPolygon,
    isInsideZone,
    isZoneActiveNow,
    estimateCost,
    speedKmhBetween,
  };
}
