// Geo utilities: distance and speed between GPS fixes.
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
  module.exports = { distanceMeters, speedKmhBetween };
}
