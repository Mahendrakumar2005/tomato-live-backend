const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { assertTestDatabase } = require('./database-safety');
const { RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey } = require('../src/modules/riders/riders.service');

const fallbackApp = createApp({ enableEval: true, aiConfig: { provider: 'none' } });
const aiApp = createApp({
  enableEval: true,
  aiConfig: { provider: 'openai', apiKey: 'test-key-placeholder', model: 'gpt-4o-mini', baseUrl: 'https://mock.ai.local/v1' },
});
const auth = (token) => ({ Authorization: `Bearer ${token}` });

describe('M7 AI Support Assistant', () => {
  let customer1;
  let customer2;
  let restaurant;
  let rider;
  let menuItemId;
  let orderId;

  beforeAll(async () => {
    await assertTestDatabase(pool);
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate();
    await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY);

    const { body } = await request(fallbackApp).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 30.9, lng: 75.8 },
      rider_capacity: 2,
    });
    [customer1, customer2] = body.customers;
    [restaurant] = body.restaurants;
    [rider] = body.riders;

    // Give rider an email/password_hash in DB to verify sensitive fields are never leaked.
    await pool.query(
      "UPDATE users SET email = 'rider-private@example.com', password_hash = '$2b$12$secret-hash-value' WHERE id = $1",
      [rider.id],
    );

    const menu = await pool.query(
      `INSERT INTO menu_items (restaurant_id, name, price, is_available)
       VALUES ($1, 'Paneer Tikka', 290, true) RETURNING id`,
      [restaurant.id],
    );
    menuItemId = menu.rows[0].id;

    const created = await request(fallbackApp)
      .post('/api/orders')
      .set(auth(customer1.token))
      .set('Idempotency-Key', 'm7-order-1')
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItemId, quantity: 2 }],
        delivery_lat: 30.915,
        delivery_lng: 75.815,
      });
    expect(created.status).toBe(201);
    orderId = created.body.id;

    // Record payment event with raw payload & mark rider assigned with live GPS.
    await pool.query("UPDATE orders SET payment_status = 'PAID', status = 'READY', rider_id = $1 WHERE id = $2", [rider.id, orderId]);
    await pool.query(
      `INSERT INTO payment_events (event_id, order_id, event_type, status, payload)
       VALUES ('evt_m7_1', $1, 'payment.succeeded', 'PAID', '{"secret_note":"do-not-leak"}'::jsonb)`,
      [orderId],
    );
    const loc = await request(fallbackApp)
      .post(`/api/riders/${rider.id}/location`)
      .set(auth(rider.token))
      .send({ lat: 30.908, lng: 75.809 });
    expect(loc.status).toBe(200);
  });

  afterAll(async () => {
    if (rider) {
      await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey(rider.id));
    }
    await pool.end();
    await redis.quit();
  });

  test('requires authentication and validates request body', async () => {
    const unauth = await request(fallbackApp).post('/api/support/ask').send({ question: 'Where is my order?' });
    expect(unauth.status).toBe(401);

    const empty = await request(fallbackApp).post('/api/support/ask').set(auth(customer1.token)).send({ question: '' });
    expect(empty.status).toBe(400);
  });

  test('uses real database tools in safe fallback mode when AI credentials are unavailable', async () => {
    const res = await request(fallbackApp)
      .post('/api/support/ask')
      .set(auth(customer1.token))
      .send({
        question: 'What is my payment status, who is my rider and where is my delivery?',
        order_id: orderId,
      });

    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('fallback');
    expect(res.body.fallback_reason).toBe('AI_CREDENTIALS_NOT_CONFIGURED');
    expect(res.body.order_id).toBe(orderId);
    expect(res.body.data.get_order_status).toMatchObject({
      found: true,
      order_id: orderId,
      status: 'READY',
      payment_status: 'PAID',
      total: 580,
    });
    expect(res.body.data.get_payment_status).toMatchObject({ found: true, payment_status: 'PAID', total: 580 });
    expect(res.body.data.get_rider_info).toMatchObject({
      found: true,
      assigned: true,
      rider: { id: rider.id, is_online: true },
    });
    expect(res.body.data.get_delivery_info.found).toBe(true);
    expect(res.body.data.explain_order_status.found).toBe(true);

    // Ensure no sensitive fields ever leak.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('rider-private@example.com');
    expect(serialized).not.toContain('secret-hash-value');
    expect(serialized).not.toContain('do-not-leak');
    expect(serialized).not.toContain('password_hash');
  });

  test('extracts order ID from question text and handles nonexistent orders without fabrication', async () => {
    const embedded = await request(fallbackApp)
      .post('/api/support/ask')
      .set(auth(customer1.token))
      .send({ question: `Can you explain order ${orderId}?` });
    expect(embedded.status).toBe(200);
    expect(embedded.body.order_id).toBe(orderId);
    expect(embedded.body.data.get_order_status.status).toBe('READY');

    const missingId = '00000000-0000-4000-8000-000000000000';
    const missing = await request(fallbackApp)
      .post('/api/support/ask')
      .set(auth(customer1.token))
      .send({ question: 'Where is this order?', order_id: missingId });
    expect(missing.status).toBe(200);
    expect(missing.body.fallback_reason).toBe('ORDER_NOT_FOUND');
    expect(missing.body.answer.toLowerCase()).toContain('could not find');
    expect(missing.body.data.get_order_status.found).toBe(false);
  });

  test('blocks unauthorized cross-customer access for explicit and embedded order IDs', async () => {
    const explicit = await request(fallbackApp)
      .post('/api/support/ask')
      .set(auth(customer2.token))
      .send({ question: 'What is the status?', order_id: orderId });
    expect(explicit.status).toBe(403);

    const embedded = await request(fallbackApp)
      .post('/api/support/ask')
      .set(auth(customer2.token))
      .send({ question: `Tell me about ${orderId}` });
    expect(embedded.status).toBe(403);

    // Without order ID, customer2 only sees their own (empty) order list.
    const recent = await request(fallbackApp)
      .post('/api/support/ask')
      .set(auth(customer2.token))
      .send({ question: 'Show my orders' });
    expect(recent.status).toBe(200);
    expect(JSON.stringify(recent.body)).not.toContain(orderId);
  });

  test('executes structured tool calling with configured AI provider and falls back on provider error', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'get_order_status', arguments: JSON.stringify({ order_id: orderId }) },
                }],
              },
            }],
          };
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                role: 'assistant',
                content: `Order ${orderId} is READY and paid in full (580.00).`,
              },
            }],
          };
        },
      });

    try {
      const res = await request(aiApp)
        .post('/api/support/ask')
        .set(auth(customer1.token))
        .send({ question: 'Check my order status', order_id: orderId });

      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('ai');
      expect(res.body.provider).toBe('openai');
      expect(res.body.tools_used).toHaveLength(1);
      expect(res.body.tools_used[0].name).toBe('get_order_status');
      expect(res.body.tools_used[0].result.status).toBe('READY');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }

    // Provider error -> graceful deterministic fallback without exposing key.
    const errSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({ ok: false, status: 500 });
    try {
      const res = await request(aiApp)
        .post('/api/support/ask')
        .set(auth(customer1.token))
        .send({ question: 'Check my order status', order_id: orderId });

      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('fallback');
      expect(res.body.fallback_reason).toBe('AI_PROVIDER_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('test-key-placeholder');
    } finally {
      errSpy.mockRestore();
    }
  });
});
