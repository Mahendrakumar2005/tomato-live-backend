const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { assertTestDatabase } = require('./database-safety');
const { hmacSha256Hex } = require('../src/modules/payments/payments.service');

const TEST_WEBHOOK_SECRET = 'whsec_ai_open_r2_test';
const app = createApp({ enableEval: true, webhookSecret: TEST_WEBHOOK_SECRET, webhookToleranceSeconds: 300 });
const unconfiguredApp = createApp({ enableEval: true, webhookSecret: null });
const auth = (token) => ({ Authorization: `Bearer ${token}` });

function signTimestamped(rawBody, timestampSeconds = Math.floor(Date.now() / 1000), secret = TEST_WEBHOOK_SECRET) {
  const sig = hmacSha256Hex(secret, `${timestampSeconds}.${rawBody}`);
  return `t=${timestampSeconds},v1=${sig}`;
}

describe('M6 Payment Webhook Security', () => {
  let customer;
  let restaurant;
  let menuItemId;

  async function createOrder(keySuffix) {
    const res = await request(app)
      .post('/api/orders')
      .set(auth(customer.token))
      .set('Idempotency-Key', `m6-${keySuffix}-${Date.now()}-${Math.random()}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItemId, quantity: 1 }],
        delivery_lat: 30.91,
        delivery_lng: 75.81,
      });
    expect(res.status).toBe(201);
    return res.body;
  }

  beforeAll(async () => {
    await assertTestDatabase(pool);
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate();

    const { body } = await request(app).post('/api/eval/actors').send({
      riders: 0,
      restaurants: 1,
      customers: 1,
      near: { lat: 30.9, lng: 75.8 },
    });
    [customer] = body.customers;
    [restaurant] = body.restaurants;

    const menu = await pool.query(
      `INSERT INTO menu_items (restaurant_id, name, price, is_available)
       VALUES ($1, 'Biryani', 320, true) RETURNING id`,
      [restaurant.id],
    );
    menuItemId = menu.rows[0].id;
  });

  afterAll(async () => {
    await pool.end();
    await redis.quit();
  });

  test('fails closed when webhook secret is not configured', async () => {
    const order = await createOrder('unconfigured');
    const raw = JSON.stringify({ event_id: 'evt_unconf_1', order_id: order.id, type: 'payment.succeeded' });
    const res = await request(unconfiguredApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(raw))
      .send(raw);

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('WEBHOOK_NOT_CONFIGURED');
  });

  test('rejects missing, invalid and tampered signatures', async () => {
    const order = await createOrder('bad-sig');
    const raw = JSON.stringify({ event_id: 'evt_bad_1', order_id: order.id, type: 'payment.succeeded' });

    const missing = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_SIGNATURE');

    const wrongSecret = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(raw, undefined, 'whsec_wrong_secret'))
      .send(raw);
    expect(wrongSecret.status).toBe(401);

    // Same JSON content, extra trailing space -> raw bytes differ -> must fail HMAC verification.
    const tamperedBytes = `${raw} `;
    const tampered = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(raw))
      .send(tamperedBytes);
    expect(tampered.status).toBe(401);

    // Field modified after signing.
    const modifiedPayload = JSON.stringify({ event_id: 'evt_bad_1', order_id: order.id, type: 'payment.failed' });
    const modified = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(raw))
      .send(modifiedPayload);
    expect(modified.status).toBe(401);

    const dbOrder = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [order.id]);
    expect(dbOrder.rows[0].payment_status).toBe('PENDING');
  });

  test('rejects signatures without a timestamp, and the old header name', async () => {
    const order = await createOrder('no-timestamp');
    const raw = JSON.stringify({ event_id: 'evt_no_ts', order_id: order.id, type: 'payment.succeeded' });
    const bodyOnly = hmacSha256Hex(TEST_WEBHOOK_SECRET, raw);
    const good = signTimestamped(raw);
    const post = (headers) => request(app).post('/api/payments/webhook')
      .set('Content-Type', 'application/json').set(headers).send(raw);

    for (const headers of [
      { 'X-Signature': bodyOnly },
      { 'X-Signature': `sha256=${bodyOnly}` },
      { 'X-Signature': `v1=${good.split('v1=')[1]}` },
      { 'X-Signature': bodyOnly, 'X-Webhook-Timestamp': String(Math.floor(Date.now() / 1000)) },
      { 'X-Webhook-Signature': good },
    ]) {
      const res = await post(headers);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    }
    const { rows } = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [order.id]);
    expect(rows[0].payment_status).toBe('PENDING');
  });

  test('blocks replay attacks with expired timestamp signatures', async () => {
    const order = await createOrder('replay-ts');
    const raw = JSON.stringify({ event_id: 'evt_replay_ts', order_id: order.id, type: 'payment.succeeded' });
    const staleTs = Math.floor(Date.now() / 1000) - 600; // 10 minutes ago (>300s window)

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(raw, staleTs))
      .send(raw);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');
  });

  test('processes valid payment webhook, enables order acceptance gating, and deduplicates replays', async () => {
    const order = await createOrder('paid-ok');
    const raw = JSON.stringify({
      event_id: 'evt_paid_1',
      order_id: order.id,
      type: 'payment.succeeded',
      amount: 320,
      currency: 'INR',
    });
    const nowTs = Math.floor(Date.now() / 1000);
    const sig = signTimestamped(raw, nowTs);

    // Before payment webhook, restaurant cannot accept order.
    const blocked = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'ACCEPTED' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('PAYMENT_REQUIRED');

    // Concurrent duplicate webhook deliveries -> only one applies.
    const responses = await Promise.all([
      request(app).post('/api/payments/webhook').set('Content-Type', 'application/json').set('X-Signature', sig).send(raw),
      request(app).post('/api/payments/webhook').set('Content-Type', 'application/json').set('X-Signature', sig).send(raw),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(responses.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(responses.filter((r) => r.body.duplicate === true)).toHaveLength(1);

    // Event persisted exactly once.
    const stored = await pool.query('SELECT event_id, status FROM payment_events WHERE event_id = $1', ['evt_paid_1']);
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].status).toBe('PAID');

    // Restaurant can now accept order.
    const accepted = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');

    // Out-of-order stale failure event must NOT downgrade PAID order.
    const failRaw = JSON.stringify({ event_id: 'evt_stale_fail', order_id: order.id, type: 'payment.failed' });
    const failRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(failRaw))
      .send(failRaw);
    expect(failRes.status).toBe(200);
    expect(failRes.body.payment_status).toBe('PAID');
    expect(failRes.body.applied).toBe(false);
  });

  test('handles failed payments, retries, amount mismatches and cancelled-order refunds safely', async () => {
    const order = await createOrder('fail-retry');

    // Amount mismatch rejected.
    const mismatchRaw = JSON.stringify({ event_id: 'evt_mismatch', order_id: order.id, type: 'payment.succeeded', amount: 1 });
    const mismatch = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(mismatchRaw))
      .send(mismatchRaw);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe('AMOUNT_MISMATCH');

    // Failure webhook sets payment_status = FAILED and blocks acceptance.
    const failRaw = JSON.stringify({ event_id: 'evt_fail_1', order_id: order.id, type: 'payment.failed' });
    const failRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(failRaw))
      .send(failRaw);
    expect(failRes.status).toBe(200);
    expect(failRes.body.payment_status).toBe('FAILED');

    const stillBlocked = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'ACCEPTED' });
    expect(stillBlocked.status).toBe(409);

    // Retry payment succeeds -> FAILED -> PAID.
    const retryRaw = JSON.stringify({ event_id: 'evt_retry_paid', order_id: order.id, status: 'PAID', amount: 320 });
    const retryRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(retryRaw))
      .send(retryRaw);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.payment_status).toBe('PAID');

    // Paid event arriving for an already CANCELLED order marks REFUND_PENDING.
    const cancelled = await createOrder('cancelled-paid');
    expect((await request(app).post(`/api/orders/${cancelled.id}/status`).set(auth(customer.token)).send({ status: 'CANCELLED' })).status).toBe(200);

    const latePayRaw = JSON.stringify({ event_id: 'evt_late_paid', order_id: cancelled.id, type: 'payment.succeeded' });
    const latePay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signTimestamped(latePayRaw))
      .send(latePayRaw);
    expect(latePay.status).toBe(200);
    expect(latePay.body.payment_status).toBe('REFUND_PENDING');
  });
});
