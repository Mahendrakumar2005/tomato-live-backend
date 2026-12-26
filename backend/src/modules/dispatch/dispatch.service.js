const { pool, withTransaction } = require('../../db/pool');
const env = require('../../config/env');
const logger = require('../../lib/logger');
const { AppError } = require('../../lib/errors');
const { trackingBus } = require('../../lib/events');
const { findNearbyRiders, markStaleRidersOffline } = require('../riders/riders.service');

async function recordOrderEvent(client, orderId, type, data = {}, actorId = null, status = null) {
  await client.query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, data)
     VALUES ($1, $2, $3, $3, $4, $5::jsonb)`,
    [orderId, type, status, actorId, JSON.stringify(data)],
  );
}

/**
 * Find the nearest eligible rider within radiusKm and create a PENDING offer.
 * Safe to call concurrently for the same order (protected by row lock + partial unique index).
 */
async function dispatchOrder(
  orderId,
  {
    radiusKm = env.DISPATCH_RADIUS_KM,
    offerTimeoutSeconds = env.DISPATCH_OFFER_TIMEOUT_SECONDS,
    offlineSeconds = env.RIDER_OFFLINE_SECONDS,
    recordNoRider = true, // false for sweeper retries, to avoid an event every few seconds
  } = {},
) {
  await markStaleRidersOffline(offlineSeconds).catch((err) => {
    logger.warn({ err }, 'Stale rider sweep failed before dispatch');
  });

  // Load restaurant coordinates and check whether the order needs dispatch.
  const precheck = await pool.query(
    `SELECT o.id, o.status, o.rider_id, r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.user_id = o.restaurant_id
      WHERE o.id = $1`,
    [orderId],
  );
  const info = precheck.rows[0];
  if (!info || info.status !== 'READY' || info.rider_id) {
    return { dispatched: false, reason: !info ? 'ORDER_NOT_FOUND' : (info.rider_id ? 'ALREADY_ASSIGNED' : 'NOT_READY') };
  }

  // Query nearby riders from Redis GEO ordered by ascending distance.
  const nearby = await findNearbyRiders({
    lat: info.restaurant_lat,
    lng: info.restaurant_lng,
    radiusKm,
  });

  const distanceByRider = new Map(nearby.map((r) => [r.rider_id, r.distance_m]));
  const nearbyIds = nearby.map((r) => r.rider_id);

  let outcome;
  try {
    outcome = await withTransaction(async (client) => {
      const order = (await client.query(
        'SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE',
        [orderId],
      )).rows[0];

      if (!order) return { dispatched: false, reason: 'ORDER_NOT_FOUND' };
      if (order.status !== 'READY') return { dispatched: false, reason: 'NOT_READY' };
      if (order.rider_id) return { dispatched: false, reason: 'ALREADY_ASSIGNED' };

      const existingPending = (await client.query(
        `SELECT id, rider_id, status, expires_at, distance_m, created_at
           FROM offers
          WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()`,
        [orderId],
      )).rows[0];
      if (existingPending) {
        return { dispatched: true, reused: true, offer: existingPending };
      }

      if (nearbyIds.length === 0) {
        if (recordNoRider) await recordOrderEvent(client, orderId, 'DISPATCH_NO_RIDER', { radius_km: radiusKm }, null, order.status);
        return { dispatched: false, reason: 'NO_ELIGIBLE_RIDER' };
      }

      // Lock one candidate at a time in strict distance order, then recount pending offers
      // on a fresh READ COMMITTED snapshot while holding the exclusive rider row lock.
      // This prevents stale-snapshot over-offering under concurrent READY bursts.
      const excluded = [];
      let chosen = null;
      while (excluded.length < nearbyIds.length) {
        const candidate = (await client.query(
          `SELECT r.user_id, r.capacity, r.active_count
             FROM riders r
             JOIN unnest($1::uuid[]) WITH ORDINALITY AS u(id, ord) ON u.id = r.user_id
            WHERE r.is_online = true
              AND r.last_ping_at >= now() - make_interval(secs => $2)
              AND r.active_count < r.capacity
              AND NOT (r.user_id = ANY($4::uuid[]))
              AND NOT EXISTS (
                SELECT 1 FROM offers o
                 WHERE o.order_id = $3 AND o.rider_id = r.user_id
              )
              AND (
                r.active_count + (
                  SELECT COUNT(*)::int
                    FROM offers p
                   WHERE p.rider_id = r.user_id
                     AND p.status = 'PENDING'
                     AND p.expires_at > now()
                )
              ) < r.capacity
            ORDER BY u.ord ASC
            LIMIT 1
            FOR UPDATE OF r SKIP LOCKED`,
          [nearbyIds, offlineSeconds, orderId, excluded],
        )).rows[0];
        if (!candidate) break;

        const { rows: freshRows } = await client.query(
          `SELECT r.active_count, r.capacity,
                  (SELECT COUNT(*)::int
                     FROM offers p
                    WHERE p.rider_id = r.user_id
                      AND p.status = 'PENDING'
                      AND p.expires_at > now()) AS pending_count
             FROM riders r
            WHERE r.user_id = $1`,
          [candidate.user_id],
        );
        const fresh = freshRows[0];
        if (fresh && fresh.active_count + fresh.pending_count < fresh.capacity) {
          chosen = candidate;
          break;
        }
        excluded.push(candidate.user_id);
      }

      if (!chosen) {
        if (recordNoRider) await recordOrderEvent(client, orderId, 'DISPATCH_NO_RIDER', { radius_km: radiusKm }, null, order.status);
        return { dispatched: false, reason: 'NO_ELIGIBLE_RIDER' };
      }

      const distanceM = distanceByRider.get(chosen.user_id) ?? null;

      const offer = (await client.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at, distance_m)
         VALUES ($1, $2, 'PENDING', now() + make_interval(secs => $3), $4)
         RETURNING id, order_id, rider_id, status, expires_at, distance_m, created_at`,
        [orderId, chosen.user_id, offerTimeoutSeconds, distanceM],
      )).rows[0];

      await recordOrderEvent(
        client,
        orderId,
        'DISPATCH_OFFERED',
        {
          offer_id: offer.id,
          rider_id: chosen.user_id,
          distance_m: distanceM,
          expires_at: offer.expires_at,
        },
        null,
        order.status,
      );

      return { dispatched: true, reused: false, offer };
    });
  } catch (err) {
    // 23505 on offers_one_pending_per_order means a concurrent dispatch already created an offer.
    if (err.code === '23505' && err.constraint === 'offers_one_pending_per_order') {
      const existing = (await pool.query(
        `SELECT id, order_id, rider_id, status, expires_at, distance_m, created_at
           FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      )).rows[0];
      return { dispatched: Boolean(existing), reused: true, offer: existing || null };
    }
    throw err;
  }

  if (outcome.dispatched && !outcome.reused) {
    trackingBus.emitOrderEvent(orderId, 'dispatch_offer', {
      order_id: orderId,
      offer_id: outcome.offer.id,
      rider_id: outcome.offer.rider_id,
      distance_m: outcome.offer.distance_m,
      expires_at: outcome.offer.expires_at,
    });
  } else if (recordNoRider && !outcome.dispatched && outcome.reason === 'NO_ELIGIBLE_RIDER') {
    trackingBus.emitOrderEvent(orderId, 'dispatch_pending', {
      order_id: orderId,
      reason: 'NO_ELIGIBLE_RIDER',
    });
  }

  return outcome;
}

/**
 * Atomically expire all overdue PENDING offers and trigger fallback dispatch
 * for each affected order still awaiting a rider.
 */
async function expirePendingOffers({ riderId = null, redispatch = true, dispatchOptions = {} } = {}) {
  const expired = await withTransaction(async (client) => {
    const params = [];
    let riderClause = '';
    if (riderId) {
      params.push(riderId);
      riderClause = `AND rider_id = $${params.length}`;
    }

    const { rows } = await client.query(
      `UPDATE offers
          SET status = 'EXPIRED',
              responded_at = now()
        WHERE status = 'PENDING'
          AND expires_at <= now()
          ${riderClause}
        RETURNING id, order_id, rider_id, distance_m`,
      params,
    );

    for (const offer of rows) {
      await recordOrderEvent(
        client,
        offer.order_id,
        'DISPATCH_EXPIRED',
        { offer_id: offer.id, rider_id: offer.rider_id },
        null,
        'READY',
      );
    }
    return rows;
  });

  if (redispatch && expired.length > 0) {
    const orderIds = [...new Set(expired.map((o) => o.order_id))];
    for (const orderId of orderIds) {
      try {
        await dispatchOrder(orderId, dispatchOptions);
      } catch (err) {
        logger.error({ err, orderId }, 'Fallback dispatch after offer expiry failed');
      }
    }
  }

  return expired;
}

async function listRiderOffers(riderId, { status = 'PENDING' } = {}) {
  const exists = await pool.query('SELECT user_id FROM riders WHERE user_id = $1', [riderId]);
  if (!exists.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Rider not found');

  await expirePendingOffers({ riderId, redispatch: true });

  const params = [riderId];
  let statusFilter = '';
  if (status && status !== 'ALL') {
    params.push(status);
    statusFilter = 'AND f.status = $2';
  }

  const { rows } = await pool.query(
    `SELECT f.id,
            f.order_id,
            f.rider_id,
            f.status,
            f.distance_m,
            f.expires_at,
            f.created_at,
            f.responded_at,
            o.status AS order_status,
            o.total AS order_total,
            o.delivery_lat,
            o.delivery_lng,
            r.lat AS restaurant_lat,
            r.lng AS restaurant_lng
       FROM offers f
       JOIN orders o ON o.id = f.order_id
       JOIN restaurants r ON r.user_id = o.restaurant_id
      WHERE f.rider_id = $1
        ${statusFilter}
      ORDER BY f.created_at DESC`,
    params,
  );
  return rows;
}

async function acceptOffer(riderId, offerId) {
  // First expire any overdue offer for this rider so an expired offer persists as EXPIRED.
  await expirePendingOffers({ riderId, redispatch: true });

  const result = await withTransaction(async (client) => {
    const lookup = (await client.query(
      'SELECT id, order_id, rider_id FROM offers WHERE id = $1',
      [offerId],
    )).rows[0];
    if (!lookup) throw new AppError(404, 'NOT_FOUND', 'Offer not found');
    if (lookup.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot accept another rider\'s offer');
    }

    // Lock in deterministic order: order -> rider -> offer to prevent deadlocks.
    const order = (await client.query(
      'SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE',
      [lookup.order_id],
    )).rows[0];
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');

    const rider = (await client.query(
      'SELECT user_id, capacity, active_count FROM riders WHERE user_id = $1 FOR UPDATE',
      [riderId],
    )).rows[0];
    if (!rider) throw new AppError(404, 'NOT_FOUND', 'Rider not found');

    const offer = (await client.query(
      'SELECT id, order_id, rider_id, status, expires_at, distance_m FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    )).rows[0];

    if (offer.status === 'ACCEPTED') {
      throw new AppError(409, 'OFFER_ALREADY_ACCEPTED', 'Offer has already been accepted');
    }
    if (offer.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }
    if (offer.status === 'REJECTED') {
      throw new AppError(409, 'OFFER_REJECTED', 'Offer has already been rejected');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is ${offer.status}`);
    }
    if (new Date(offer.expires_at).getTime() <= Date.now()) {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }
    if (order.status !== 'READY') {
      throw new AppError(409, 'INVALID_STATE_TRANSITION', `Order is ${order.status} and cannot be assigned`);
    }
    if (order.rider_id) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to a rider');
    }
    if (rider.active_count >= rider.capacity) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum delivery capacity');
    }

    const updatedOffer = (await client.query(
      `UPDATE offers
          SET status = 'ACCEPTED', responded_at = now()
        WHERE id = $1 AND status = 'PENDING'
        RETURNING id, order_id, rider_id, status, distance_m, expires_at, created_at, responded_at`,
      [offerId],
    )).rows[0];
    if (!updatedOffer) {
      throw new AppError(409, 'OFFER_NOT_PENDING', 'Offer is no longer pending');
    }

    await client.query(
      `UPDATE offers
          SET status = 'CANCELLED', responded_at = now()
        WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [order.id, offerId],
    );

    const assigned = await client.query(
      `UPDATE orders
          SET rider_id = $1, updated_at = now()
        WHERE id = $2 AND rider_id IS NULL
        RETURNING id, rider_id, status`,
      [riderId, order.id],
    );
    if (assigned.rowCount !== 1) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to a rider');
    }

    const bumped = await client.query(
      `UPDATE riders
          SET active_count = active_count + 1
        WHERE user_id = $1 AND active_count < capacity
        RETURNING active_count, capacity`,
      [riderId],
    );
    if (bumped.rowCount !== 1) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum delivery capacity');
    }

    await recordOrderEvent(
      client,
      order.id,
      'DISPATCH_ASSIGNED',
      { offer_id: offerId, rider_id: riderId, distance_m: updatedOffer.distance_m },
      riderId,
      order.status,
    );

    return {
      offer: updatedOffer,
      order: assigned.rows[0],
      rider: { id: riderId, active_count: bumped.rows[0].active_count, capacity: bumped.rows[0].capacity },
    };
  });

  trackingBus.emitOrderEvent(result.order.id, 'rider_assigned', {
    order_id: result.order.id,
    rider_id: riderId,
    offer_id: offerId,
    status: result.order.status,
  });

  return result;
}

async function rejectOffer(riderId, offerId, dispatchOptions = {}) {
  await expirePendingOffers({ riderId, redispatch: true, dispatchOptions });

  const rejected = await withTransaction(async (client) => {
    const offer = (await client.query(
      'SELECT id, order_id, rider_id, status, expires_at FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    )).rows[0];
    if (!offer) throw new AppError(404, 'NOT_FOUND', 'Offer not found');
    if (offer.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot reject another rider\'s offer');
    }
    if (offer.status === 'REJECTED') {
      throw new AppError(409, 'OFFER_ALREADY_REJECTED', 'Offer has already been rejected');
    }
    if (offer.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is ${offer.status}`);
    }

    const updated = (await client.query(
      `UPDATE offers
          SET status = 'REJECTED', responded_at = now()
        WHERE id = $1
        RETURNING id, order_id, rider_id, status, distance_m, expires_at, created_at, responded_at`,
      [offerId],
    )).rows[0];

    await recordOrderEvent(
      client,
      offer.order_id,
      'DISPATCH_REJECTED',
      { offer_id: offerId, rider_id: riderId },
      riderId,
      'READY',
    );
    return updated;
  });

  // Trigger immediate fallback dispatch to the next nearest eligible rider.
  let fallback = null;
  try {
    fallback = await dispatchOrder(rejected.order_id, dispatchOptions);
  } catch (err) {
    logger.error({ err, orderId: rejected.order_id }, 'Fallback dispatch after offer rejection failed');
  }

  return { offer: rejected, fallback };
}

// Where the next retry batch starts, so old undeliverable orders cannot starve newer ones.
let retryCursor = null;

/**
 * Retry READY orders that have no rider and no pending offer, e.g. because no rider
 * was online or free when the order first became READY.
 */
async function retryUnassignedOrders({ limit = 50, dispatchOptions = {} } = {}) {
  await markStaleRidersOffline(dispatchOptions.offlineSeconds ?? env.RIDER_OFFLINE_SECONDS);

  const { rows } = await pool.query(
    `SELECT o.id, o.created_at::text AS created_at
       FROM orders o
      WHERE o.status = 'READY'
        AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        AND EXISTS (SELECT 1 FROM riders r WHERE r.is_online AND r.active_count < r.capacity)
        AND ($2::timestamptz IS NULL OR (o.created_at, o.id) > ($2::timestamptz, $3::uuid))
      ORDER BY o.created_at, o.id
      LIMIT $1`,
    [limit, retryCursor?.created_at ?? null, retryCursor?.id ?? null],
  );
  retryCursor = rows.length === limit ? rows[rows.length - 1] : null;

  let dispatched = 0;
  for (const { id } of rows) {
    try {
      const outcome = await dispatchOrder(id, { ...dispatchOptions, recordNoRider: false });
      if (outcome.dispatched) dispatched += 1;
    } catch (err) {
      logger.error({ err, orderId: id }, 'Retry dispatch failed');
    }
  }
  return dispatched;
}

function startDispatchSweeper(intervalMs = env.DISPATCH_SWEEP_INTERVAL_MS) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // never overlap a slow sweep
    running = true;
    try {
      await expirePendingOffers();
      await retryUnassignedOrders();
    } catch (err) {
      logger.error({ err }, 'Dispatch sweep error');
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return timer;
}

module.exports = {
  dispatchOrder,
  expirePendingOffers,
  retryUnassignedOrders,
  listRiderOffers,
  acceptOffer,
  rejectOffer,
  startDispatchSweeper,
};
