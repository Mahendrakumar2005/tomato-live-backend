const { pool } = require('../../db/pool');
const env = require('../../config/env');
const redis = require('../../lib/redis');
const logger = require('../../lib/logger');
const { AppError } = require('../../lib/errors');
const { trackingBus } = require('../../lib/events');
const { estimateEta } = require('../../lib/geo');

const RIDER_GEO_KEY = 'riders:locations';
const RIDER_LAST_SEEN_KEY = 'riders:last_seen';
const RIDER_META_PREFIX = 'riders:location:';
const MAX_REDIS_LAT = 85.05112878;

const riderMetaKey = (riderId) => `${RIDER_META_PREFIX}${riderId}`;

function isRiderOnline(lastPingAt, nowMs = Date.now(), offlineSeconds = env.RIDER_OFFLINE_SECONDS) {
  if (!lastPingAt) return false;
  const pingMs = lastPingAt instanceof Date ? lastPingAt.getTime() : Number(new Date(lastPingAt).getTime());
  if (!Number.isFinite(pingMs)) return false;
  return nowMs - pingMs <= offlineSeconds * 1000;
}

async function notifyActiveOrderLocations(riderId, location) {
  try {
    const { rows } = await pool.query(
      `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng, r.lat AS restaurant_lat, r.lng AS restaurant_lng
         FROM orders o
         JOIN restaurants r ON r.user_id = o.restaurant_id
        WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
      [riderId],
    );
    const riderPoint = { lat: location.lat, lng: location.lng };
    for (const row of rows) {
      const targetPoint = row.status === 'READY'
        ? { lat: row.restaurant_lat, lng: row.restaurant_lng }
        : { lat: row.delivery_lat, lng: row.delivery_lng };
      const eta = estimateEta({ origin: riderPoint, destination: targetPoint });
      trackingBus.emitOrderEvent(row.id, 'rider_location', {
        order_id: row.id,
        rider_id: riderId,
        lat: location.lat,
        lng: location.lng,
        updated_at: location.updated_at,
        ...(eta && { eta, eta_minutes: eta.eta_minutes, distance_km: eta.distance_km }),
      });
    }
  } catch (err) {
    logger.warn({ err, riderId }, 'Failed to emit rider location tracking event');
  }
}

async function updateRiderLocation(riderId, { lat, lng }) {
  const existing = await pool.query(
    'SELECT user_id FROM riders WHERE user_id = $1',
    [riderId],
  );
  if (!existing.rows[0]) {
    throw new AppError(404, 'NOT_FOUND', 'Rider not found');
  }

  const now = new Date();
  const nowMs = now.getTime();
  const updatedAt = now.toISOString();

  try {
    const pipeline = redis.multi();
    if (Math.abs(lat) <= MAX_REDIS_LAT) {
      // Redis GEOADD expects longitude first, then latitude.
      pipeline.geoadd(RIDER_GEO_KEY, lng, lat, riderId);
    } else {
      pipeline.zrem(RIDER_GEO_KEY, riderId);
    }
    pipeline.hset(riderMetaKey(riderId), {
      lat: String(lat),
      lng: String(lng),
      updated_at: updatedAt,
      updated_at_ms: String(nowMs),
    });
    pipeline.zadd(RIDER_LAST_SEEN_KEY, nowMs, riderId);
    const results = await pipeline.exec();
    if (!results) throw new Error('Redis pipeline returned no results');
    for (const [cmdErr] of results) {
      if (cmdErr) throw cmdErr;
    }
  } catch (err) {
    logger.error({ err, riderId }, 'Failed to store rider location in Redis');
    throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Location store is temporarily unavailable');
  }

  await pool.query(
    'UPDATE riders SET is_online = true, last_ping_at = $1 WHERE user_id = $2',
    [now, riderId],
  );

  const payload = {
    rider_id: riderId,
    lat,
    lng,
    updated_at: updatedAt,
    is_online: true,
    geo_indexed: Math.abs(lat) <= MAX_REDIS_LAT,
  };

  await notifyActiveOrderLocations(riderId, payload);
  return payload;
}

async function markStaleRidersOffline(offlineSeconds = env.RIDER_OFFLINE_SECONDS) {
  const { rows } = await pool.query(
    `UPDATE riders
        SET is_online = false
      WHERE is_online = true
        AND (last_ping_at IS NULL OR last_ping_at < now() - make_interval(secs => $1))
      RETURNING user_id`,
    [offlineSeconds],
  );
  if (rows.length > 0) {
    const staleIds = rows.map((r) => r.user_id);
    try {
      await redis.zrem(RIDER_GEO_KEY, ...staleIds);
    } catch (err) {
      logger.warn({ err, count: staleIds.length }, 'Failed to prune offline riders from Redis GEO');
    }
  }
  return rows.map((r) => r.user_id);
}

async function getRiderLocation(riderId, { offlineSeconds = env.RIDER_OFFLINE_SECONDS } = {}) {
  const { rows } = await pool.query(
    'SELECT user_id, capacity, active_count, is_online, last_ping_at FROM riders WHERE user_id = $1',
    [riderId],
  );
  const rider = rows[0];
  if (!rider) throw new AppError(404, 'NOT_FOUND', 'Rider not found');

  let meta = null;
  let geoPos = null;
  let cacheDegraded = false;
  try {
    meta = await redis.hgetall(riderMetaKey(riderId));
    const pos = await redis.geopos(RIDER_GEO_KEY, riderId);
    if (pos && pos[0]) {
      geoPos = { lng: Number(pos[0][0]), lat: Number(pos[0][1]) };
    }
  } catch (err) {
    cacheDegraded = true;
    logger.warn({ err, riderId }, 'Failed to read rider location from Redis');
  }

  const lastPingIso = rider.last_ping_at ? new Date(rider.last_ping_at).toISOString() : (meta?.updated_at || null);
  const online = isRiderOnline(lastPingIso, Date.now(), offlineSeconds);

  if (!online && rider.is_online) {
    await pool.query('UPDATE riders SET is_online = false WHERE user_id = $1', [riderId]);
    if (!cacheDegraded) {
      try {
        await redis.zrem(RIDER_GEO_KEY, riderId);
      } catch (err) {
        logger.warn({ err, riderId }, 'Failed to remove stale rider from Redis GEO');
      }
    }
  }

  const lat = meta?.lat !== undefined ? Number(meta.lat) : (geoPos?.lat ?? null);
  const lng = meta?.lng !== undefined ? Number(meta.lng) : (geoPos?.lng ?? null);

  return {
    rider_id: riderId,
    lat,
    lng,
    updated_at: lastPingIso,
    is_online: online,
    offline_after_seconds: offlineSeconds,
    ...(cacheDegraded && { cache_status: 'degraded' }),
  };
}

/** Find nearby riders ordered by ascending distance (in meters) using Redis GEOSEARCH. */
async function findNearbyRiders({ lat, lng, radiusKm = env.DISPATCH_RADIUS_KM }) {
  if (Math.abs(lat) > MAX_REDIS_LAT) return [];
  try {
    const raw = await redis.geosearch(
      RIDER_GEO_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'WITHDIST',
    );
    if (!Array.isArray(raw)) return [];
    const results = [];
    for (const entry of raw) {
      const [riderId, distKmStr] = entry;
      const distKm = Number(distKmStr);
      if (!riderId || !Number.isFinite(distKm)) continue;
      results.push({ rider_id: riderId, distance_m: Math.round(distKm * 100000) / 100 });
    }
    return results;
  } catch (err) {
    logger.warn({ err }, 'Redis GEOSEARCH failed during dispatch lookup');
    return [];
  }
}

module.exports = {
  RIDER_GEO_KEY,
  RIDER_LAST_SEEN_KEY,
  riderMetaKey,
  isRiderOnline,
  updateRiderLocation,
  getRiderLocation,
  markStaleRidersOffline,
  findNearbyRiders,
};
