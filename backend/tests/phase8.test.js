const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { assertTestDatabase } = require('./database-safety');
const { hmacSha256Hex } = require('../src/modules/payments/payments.service');
const { retryUnassignedOrders } = require('../src/modules/dispatch/dispatch.service');
const { RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey } = require('../src/modules/riders/riders.service');

const SECRET = 'whsec_ai_open_r2_test';
const app = createApp({ enableEval: true, webhookSecret: SECRET, aiConfig: { provider: 'none' } });
const aiApp = createApp({ aiConfig: { provider: 'openai', apiKey: 'test-key', baseUrl: 'https://mock.ai.local/v1' } });
const auth = (t) => ({ Authorization: `Bearer ${t}` });

let rider;
let restaurant;
let otherRestaurant;
let customer;
let menuItem;
let orderId;

beforeAll(async () => {
  await assertTestDatabase(pool);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
  await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY);
  const { body } = await request(app).post('/api/eval/actors')
    .send({ riders: 1, restaurants: 2, customers: 1, near: { lat: 30.9, lng: 75.8 } });
  [rider] = body.riders;
  [restaurant, otherRestaurant] = body.restaurants;
  [customer] = body.customers;
});

afterAll(async () => {
  await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey(rider.id));
  await pool.end();
  await redis.quit();
});

const setStatus = (actor, status) => request(app).post(`/api/orders/${orderId}/status`)
  .set(auth(actor.token)).send({ status });
const ask = (target) => request(target).post('/api/support/ask').set(auth(customer.token))
  .send({ question: 'Why is my order late?', order_id: orderId });
const delayCode = async () => (await ask(app)).body.data.explain_order_status.delay_reason.code;

describe('full order flow through the public API only', () => {
  test('a restaurant manages its own menu', async () => {
    const path = `/api/restaurants/${restaurant.id}/menu`;
    const item = { name: 'Thali', price: 249.5 };
    expect((await request(app).post(path).send(item)).status).toBe(401);
    expect((await request(app).post(path).set(auth(customer.token)).send(item)).status).toBe(403);
    expect((await request(app).post(path).set(auth(otherRestaurant.token)).send(item)).status).toBe(403);
    expect((await request(app).post(path).set(auth(restaurant.token)).send({ name: 'x', price: -1 })).status).toBe(400);
    expect((await request(app).post(path).set(auth(restaurant.token)).send(item)).status).toBe(201);
    const menu = await request(app).get(path).set(auth(customer.token));
    [menuItem] = menu.body.items;
    expect(menuItem).toMatchObject({ name: 'Thali', price: '249.50' });
  });

  test('order, signed payment, accept and ready with no rider online', async () => {
    const created = await request(app).post('/api/orders').set(auth(customer.token))
      .set('Idempotency-Key', 'e2e-1')
      .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: menuItem.id, quantity: 2 }], delivery: { lat: 30.91, lng: 75.81 } });
    expect(created.status).toBe(201);
    orderId = created.body.id;
    expect(await delayCode()).toBe('AWAITING_PAYMENT');

    const raw = JSON.stringify({ event_id: 'evt_e2e', order_id: orderId, type: 'payment.succeeded', amount: 499 });
    const paid = await request(app).post('/api/payments/webhook').set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', `sha256=${hmacSha256Hex(SECRET, raw)}`).send(raw);
    expect(paid.body.payment_status).toBe('PAID');
    expect((await setStatus(restaurant, 'ACCEPTED')).status).toBe(200);
    expect(await delayCode()).toBe('FOOD_PREPARING');
    expect((await setStatus(restaurant, 'READY')).status).toBe(200);
    expect(await delayCode()).toBe('NO_RIDER_AVAILABLE');
  });

  test('the sweeper offers the waiting order once a rider comes online', async () => {
    const events = async () => (await pool.query('SELECT count(*)::int AS n FROM order_events WHERE order_id = $1', [orderId])).rows[0].n;
    const before = await events();
    expect(await retryUnassignedOrders()).toBe(0);
    expect(await events()).toBe(before); // idle retries do not spam the history

    await request(app).post(`/api/riders/${rider.id}/location`).set(auth(rider.token)).send({ lat: 30.9, lng: 75.8 });
    expect(await retryUnassignedOrders()).toBe(1);
    expect(await delayCode()).toBe('AWAITING_RIDER_RESPONSE');
  });

  test('a tool-less AI reply is replaced with a grounded fallback', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'Delivered 5 minutes ago.' } }] }),
    });
    try {
      const res = await ask(aiApp);
      expect(res.body).toMatchObject({ mode: 'fallback', fallback_reason: 'AI_ANSWER_NOT_GROUNDED' });
      expect(res.body.answer).not.toContain('Delivered 5 minutes ago');
      expect(res.body.answer).toContain('currently READY');
    } finally {
      spy.mockRestore();
    }
  });

  test('rider accepts and delivers', async () => {
    const list = await request(app).get(`/api/riders/${rider.id}/offers`).set(auth(rider.token));
    const accept = await request(app).post(`/api/riders/${rider.id}/offers/${list.body.offers[0].id}/accept`).set(auth(rider.token));
    expect(accept.status).toBe(200);
    expect(await delayCode()).toBe('RIDER_EN_ROUTE_TO_RESTAURANT');
    expect((await setStatus(rider, 'PICKED_UP')).status).toBe(200);
    expect(await delayCode()).toBe('RIDER_EN_ROUTE_TO_CUSTOMER');
    expect((await setStatus(rider, 'DELIVERED')).status).toBe(200);
    expect(await delayCode()).toBe('NOT_APPLICABLE');
  });
});
