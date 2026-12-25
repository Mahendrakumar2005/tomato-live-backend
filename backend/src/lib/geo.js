const EARTH_RADIUS_KM = 6371;
const toRad = (deg) => (deg * Math.PI) / 180;

function isValidPoint(point) {
  return (
    point
    && Number.isFinite(Number(point.lat))
    && Number.isFinite(Number(point.lng))
    && Number(point.lat) >= -90
    && Number(point.lat) <= 90
    && Number(point.lng) >= -180
    && Number(point.lng) <= 180
  );
}

/** Great-circle Haversine distance in kilometers. */
function haversineKm(from, to) {
  if (!isValidPoint(from) || !isValidPoint(to)) return null;
  const lat1 = toRad(Number(from.lat));
  const lat2 = toRad(Number(to.lat));
  const dLat = toRad(Number(to.lat) - Number(from.lat));
  const dLng = toRad(Number(to.lng) - Number(from.lng));

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const a = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return Math.round(EARTH_RADIUS_KM * c * 100) / 100;
}

/**
 * Estimate delivery ETA strictly from real coordinates using Haversine distance.
 * Returns null if coordinates are missing; never fabricates GPS positions.
 */
function estimateEta({ origin, destination, speedKmh = 25, bufferMinutes = 2 }) {
  const distanceKm = haversineKm(origin, destination);
  if (distanceKm === null || !Number.isFinite(speedKmh) || speedKmh <= 0) return null;
  const travelMinutes = (distanceKm / speedKmh) * 60;
  const etaMinutes = Math.max(1, Math.ceil(travelMinutes + bufferMinutes));
  return {
    distance_km: distanceKm,
    eta_minutes: etaMinutes,
    basis: 'haversine',
  };
}

module.exports = { haversineKm, estimateEta };
