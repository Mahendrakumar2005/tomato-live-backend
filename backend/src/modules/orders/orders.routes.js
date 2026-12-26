const { Router } = require('express');
const { z } = require('zod');
const crypto = require('node:crypto');
const { authenticate } = require('../../middleware/auth');
const { validateBody } = require('../../middleware/validate');
const { pool } = require('../../db/pool');
const { createOrder, listOrders, getOrder, transitionOrder } = require('./orders.service');
const { getRiderLocation } = require('../riders/riders.service');
const { trackingBus } = require('../../lib/events');
const { estimateEta } = require('../../lib/geo');
const { AppError } = require('../../lib/errors');

const uuidSchema = z.string().uuid();

function assertValidUuid(id) {
  if (!uuidSchema.safeParse(id).success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order ID format');
  }
}

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({
    menu_item_id: z.string().uuid(),
    quantity: z.number().int().min(1).max(99),
  })).min(1).max(100),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  delivery: locationSchema.optional(),
}).superRefine((value, ctx) => {
  const lat = value.delivery_lat ?? value.delivery?.lat;
  const lng = value.delivery_lng ?? value.delivery?.lng;
  if (lat === undefined || lng === undefined) {
    ctx.addIssue({ code: 'custom', message: 'Delivery latitude and longitude are required', path: ['delivery'] });
  }
}).transform((value) => ({
  restaurant_id: value.restaurant_id,
  items: value.items,
  delivery_lat: value.delivery_lat ?? value.delivery.lat,
  delivery_lng: value.delivery_lng ?? value.delivery.lng,
}));

const statusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

const listSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

function writeSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sanitizeTrackingEvent(actor, eventName, data) {
  if (eventName === 'dispatch_offer' && actor.role !== 'admin') {
    return {
      order_id: data.order_id,
      status: 'OFFER_SENT',
      expires_at: data.expires_at,
    };
  }
  return data;
}

const router = Router();

router.post('/', authenticate, validateBody(createSchema), async (req, res) => {
  if (req.user.role !== 'customer') throw new AppError(403, 'FORBIDDEN', 'Only customers can create orders');
  const key = req.get('Idempotency-Key')?.trim();
  if (!key || key.length > 255) throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key header is required');
  const requestHash = crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
  const result = await createOrder(req.user.id, key, requestHash, req.body);
  res.status(result.replayed ? 200 : 201).json(result.order);
});

router.get('/', authenticate, async (req, res) => {
  const query = listSchema.safeParse(req.query);
  if (!query.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid status, limit or offset');
  res.json({ orders: await listOrders(req.user, query.data) });
});

router.get('/:id/track', authenticate, async (req, res) => {
  assertValidUuid(req.params.id);
  await getOrder(req.params.id, req.user); // authorise before subscribing

  // Subscribe before reading the snapshot; events arriving meanwhile are held back.
  const pending = [];
  let live = false;
  let cleanedUp = false;
  let heartbeat;
  const send = ({ event, data }) => writeSseEvent(res, event, sanitizeTrackingEvent(req.user, event, data));
  const unsubscribe = trackingBus.subscribeOrder(req.params.id, (message) => {
    if (live) send(message);
    else pending.push(message);
  });
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe();
  };
  res.on('close', cleanup);
  if (res.destroyed) cleanup();

  const order = await getOrder(req.params.id, req.user);

  const finished = ['DELIVERED', 'CANCELLED'].includes(order.status);
  let riderLocation = null;
  if (order.rider_id && !finished) {
    try {
      const loc = await getRiderLocation(order.rider_id);
      if (loc.lat !== null && loc.lng !== null) {
        riderLocation = {
          rider_id: loc.rider_id,
          lat: loc.lat,
          lng: loc.lng,
          updated_at: loc.updated_at,
          is_online: loc.is_online,
        };
      }
    } catch {
      riderLocation = null;
    }
  }

  let eta = null;
  if (!finished) {
    const restRow = (await pool.query(
      'SELECT lat, lng FROM restaurants WHERE user_id = $1',
      [order.restaurant_id],
    )).rows[0];
    const origin = riderLocation
      ? { lat: riderLocation.lat, lng: riderLocation.lng }
      : (restRow ? { lat: restRow.lat, lng: restRow.lng } : null);
    const destination = order.status === 'READY' && riderLocation && restRow
      ? { lat: restRow.lat, lng: restRow.lng }
      : { lat: order.delivery_lat, lng: order.delivery_lng };
    if (origin && destination) {
      eta = estimateEta({ origin, destination });
    }
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  writeSseEvent(res, 'snapshot', {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    updated_at: order.updated_at,
    rider_location: riderLocation,
    eta,
    ...(eta && { eta_minutes: eta.eta_minutes, distance_km: eta.distance_km }),
  });

  pending.splice(0).forEach(send);
  live = true;
  if (cleanedUp) return;

  const heartbeatMs = req.app.get('sseHeartbeatMs') || 15000;
  heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
  }, heartbeatMs);
  heartbeat.unref();

});

router.get('/:id', authenticate, async (req, res) => {
  assertValidUuid(req.params.id);
  res.json(await getOrder(req.params.id, req.user));
});

router.post('/:id/status', authenticate, validateBody(statusSchema), async (req, res) => {
  assertValidUuid(req.params.id);
  res.json(await transitionOrder(req.params.id, req.user, req.body.status));
});

module.exports = router;
