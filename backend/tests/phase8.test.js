const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { assertTestDatabase } = require('./database-safety');
const { hmacSha256Hex } = require('../src/modules/payments/payments.service');
const { retryUnassignedOrders, expirePendingOffers } = require('../src/modules/dispatch/dispatch.service');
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
    const t = Math.floor(Date.now() / 1000);
    const paid = await request(app).post('/api/payments/webhook').set('Content-Type', 'application/json')
      .set('X-Signature', `t=${t},v1=${hmacSha256Hex(SECRET, `${t}.${raw}`)}`).send(raw);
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

    // The rider keeps moving after delivery; the finished order must not show it.
    const support = await request(app).post('/api/support/ask').set(auth(customer.token))
      .send({ question: 'Where is my rider?', order_id: orderId });
    expect(support.body.data.get_rider_info.rider).toEqual({ id: rider.id, name: expect.any(String) });
    expect(support.body.answer).not.toContain('location:');
    const server = app.listen(0);
    try {
      const controller = new AbortController();
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/orders/${orderId}/track`,
        { headers: auth(customer.token), signal: controller.signal });
      const { value } = await res.body.getReader().read();
      controller.abort();
      expect(new TextDecoder().decode(value)).toContain('"rider_location":null');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

test('a rider who comes online after an offer expires or is rejected still gets the order, once', async () => {
  const actors = (await request(app).post('/api/eval/actors')
    .send({ riders: 3, restaurants: 1, customers: 1, near: { lat: 12, lng: 77 } })).body;
  const [first, second, third] = actors.riders;
  const [shop] = actors.restaurants;
  const [buyer] = actors.customers;
  const online = (r) => request(app).post(`/api/riders/${r.id}/location`).set(auth(r.token)).send({ lat: 12, lng: 77 });
  const item = (await request(app).post(`/api/restaurants/${shop.id}/menu`).set(auth(shop.token)).send({ name: 'Roll', price: 90 })).body;
  const { id } = (await request(app).post('/api/orders').set(auth(buyer.token)).set('Idempotency-Key', 'fallback')
    .send({ restaurant_id: shop.id, items: [{ menu_item_id: item.id, quantity: 1 }], delivery: { lat: 12.01, lng: 77.01 } })).body;
  const offers = async () => (await pool.query('SELECT id, rider_id, status FROM offers WHERE order_id = $1 ORDER BY created_at', [id])).rows;

  await online(first);
  await pool.query("UPDATE orders SET payment_status = 'PAID', status = 'READY' WHERE id = $1", [id]);
  await retryUnassignedOrders();
  await pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE order_id = $1", [id]);
  await expirePendingOffers();
  await online(second);
  await Promise.all([retryUnassignedOrders(), retryUnassignedOrders()]);
  let list = await offers();
  expect(list.map((o) => [o.rider_id, o.status])).toEqual([[first.id, 'EXPIRED'], [second.id, 'PENDING']]);

  await request(app).post(`/api/riders/${second.id}/offers/${list[1].id}/reject`).set(auth(second.token));
  await online(third);
  await Promise.all([retryUnassignedOrders(), retryUnassignedOrders()]);
  list = await offers();
  expect(list.map((o) => o.status)).toEqual(['EXPIRED', 'REJECTED', 'PENDING']);
  expect(list[2].rider_id).toBe(third.id);
});
