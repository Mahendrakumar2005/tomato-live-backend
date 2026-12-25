const crypto = require('node:crypto');
const { withTransaction } = require('../../db/pool');
const env = require('../../config/env');
const { AppError } = require('../../lib/errors');
const { trackingBus } = require('../../lib/events');

const HEX_64_RE = /^[a-f0-9]{64}$/i;

function timingSafeHexEqual(providedHex, expectedHex) {
  if (!HEX_64_RE.test(providedHex) || !HEX_64_RE.test(expectedHex)) return false;
  const a = Buffer.from(providedHex.toLowerCase(), 'hex');
  const b = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function hmacSha256Hex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

function parseCompoundSignature(headerValue) {
  const parts = headerValue.split(',').map((p) => p.trim());
  let timestamp;
  let v1;
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't') timestamp = val;
    if (key === 'v1') v1 = val;
  }
  return { timestamp, v1 };
}

function assertFreshTimestamp(rawTimestamp, toleranceSeconds, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!/^\d+$/.test(rawTimestamp)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook timestamp');
  }
  const ts = Number(rawTimestamp);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) {
    throw new AppError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed replay window');
  }
  return rawTimestamp;
}

/**
 * Verify HMAC-SHA256 webhook signature against the exact raw request body.
 * Supports:
 *   - `t=<unix>,v1=<hex>` (signed payload: `<t>.<rawBody>`)
 *   - `sha256=<hex>` or `<hex>` with optional `X-Webhook-Timestamp` header
 */
function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  timestampHeader,
  secret,
  toleranceSeconds = env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
}) {
  if (!secret) {
    throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'Payment webhook secret is not configured');
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    throw new AppError(400, 'INVALID_PAYLOAD', 'Webhook body must be raw JSON bytes');
  }
  const rawSig = (signatureHeader || '').trim();
  if (!rawSig) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing webhook signature');
  }

  if (rawSig.includes('v1=') && rawSig.includes('t=')) {
    const { timestamp, v1 } = parseCompoundSignature(rawSig);
    if (!timestamp || !v1) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed webhook signature header');
    }
    const validTs = assertFreshTimestamp(timestamp, toleranceSeconds);
    const signedPayload = Buffer.concat([Buffer.from(`${validTs}.`, 'utf8'), rawBody]);
    const expected = hmacSha256Hex(secret, signedPayload);
    if (!timingSafeHexEqual(v1, expected)) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
    }
    return { scheme: 'timestamped_hmac_sha256', timestamp: Number(validTs) };
  }

  const normalizedSig = rawSig.startsWith('sha256=') ? rawSig.slice('sha256='.length).trim() : rawSig;
  const rawTs = (timestampHeader || '').trim();
  if (rawTs) {
    const validTs = assertFreshTimestamp(rawTs, toleranceSeconds);
    const signedPayload = Buffer.concat([Buffer.from(`${validTs}.`, 'utf8'), rawBody]);
    const expected = hmacSha256Hex(secret, signedPayload);
    if (!timingSafeHexEqual(normalizedSig, expected)) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
    }
    return { scheme: 'timestamped_hmac_sha256', timestamp: Number(validTs) };
  }

  const expected = hmacSha256Hex(secret, rawBody);
  if (!timingSafeHexEqual(normalizedSig, expected)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }
  return { scheme: 'hmac_sha256', timestamp: null };
}

function resolveTargetPaymentStatus(payload) {
  const statusRaw = payload.status ? payload.status.toUpperCase() : null;
  if (statusRaw === 'PAID' || statusRaw === 'SUCCEEDED') return 'PAID';
  if (statusRaw === 'FAILED') return 'FAILED';
  if (statusRaw === 'REFUND_PENDING') return 'REFUND_PENDING';
  if (statusRaw === 'PENDING') return 'PENDING';

  const eventType = (payload.event_type || payload.type || '').toLowerCase();
  if (eventType === 'payment.succeeded' || eventType === 'payment.paid') return 'PAID';
  if (eventType === 'payment.failed') return 'FAILED';
  if (eventType === 'payment.refund_pending' || eventType === 'payment.refunded') return 'REFUND_PENDING';
  return null;
}

async function processPaymentEvent(payload) {
  const targetStatus = resolveTargetPaymentStatus(payload);
  if (!targetStatus) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Unable to determine payment status from event payload');
  }
  const eventType = payload.event_type || payload.type || `payment.${targetStatus.toLowerCase()}`;

  const result = await withTransaction(async (client) => {
    const order = (await client.query(
      'SELECT id, status, payment_status, total FROM orders WHERE id = $1 FOR UPDATE',
      [payload.order_id],
    )).rows[0];
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }

    const inserted = await client.query(
      `INSERT INTO payment_events (event_id, order_id, event_type, status, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [payload.event_id, payload.order_id, eventType, targetStatus, JSON.stringify(payload)],
    );

    if (inserted.rowCount === 0) {
      return {
        received: true,
        duplicate: true,
        event_id: payload.event_id,
        order_id: order.id,
        payment_status: order.payment_status,
        order_status: order.status,
      };
    }

    if (payload.amount !== undefined && Math.abs(Number(payload.amount) - Number(order.total)) > 0.009) {
      throw new AppError(400, 'AMOUNT_MISMATCH', 'Payment amount does not match order total');
    }

    let nextPaymentStatus = order.payment_status;
    let applied = false;

    if (targetStatus === 'PAID') {
      if (order.status === 'CANCELLED') {
        nextPaymentStatus = 'REFUND_PENDING';
        applied = order.payment_status !== 'REFUND_PENDING';
      } else if (order.payment_status === 'PENDING' || order.payment_status === 'FAILED') {
        nextPaymentStatus = 'PAID';
        applied = true;
      }
    } else if (targetStatus === 'FAILED') {
      // Never downgrade an already PAID or REFUND_PENDING order on a stale failure webhook.
      if (order.payment_status === 'PENDING') {
        nextPaymentStatus = 'FAILED';
        applied = true;
      }
    } else if (targetStatus === 'REFUND_PENDING') {
      if (order.payment_status === 'PAID') {
        nextPaymentStatus = 'REFUND_PENDING';
        applied = true;
      }
    }

    if (applied) {
      await client.query(
        'UPDATE orders SET payment_status = $1, updated_at = now() WHERE id = $2',
        [nextPaymentStatus, order.id],
      );
      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, data)
         VALUES ($1, $2, $3, $3, $4::jsonb)`,
        [
          order.id,
          `PAYMENT_${nextPaymentStatus}`,
          order.status,
          JSON.stringify({
            event_id: payload.event_id,
            event_type: eventType,
            from_payment_status: order.payment_status,
            to_payment_status: nextPaymentStatus,
          }),
        ],
      );
    }

    return {
      received: true,
      duplicate: false,
      applied,
      event_id: payload.event_id,
      order_id: order.id,
      payment_status: nextPaymentStatus,
      order_status: order.status,
    };
  });

  if (result.applied) {
    trackingBus.emitOrderEvent(result.order_id, 'payment_status', {
      order_id: result.order_id,
      event_id: result.event_id,
      payment_status: result.payment_status,
      order_status: result.order_status,
    });
  }

  return result;
}

module.exports = {
  verifyWebhookSignature,
  processPaymentEvent,
  hmacSha256Hex,
};
