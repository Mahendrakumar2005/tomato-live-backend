const http = require('node:http');
const crypto = require('node:crypto');
const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { trackingBus } = require('../src/lib/events');
const { assertTestDatabase } = require('./database-safety');

const SECRET = 'whsec_ai_open_r2_test';
const app = createApp({ webhookSecret: SECRET });
const auth = (u) => ({ Authorization: `Bearer ${u.token}` });
let restaurant;
let rival;
let customer;
let stranger;

async function register(role, email, extra = {}) {
  const res = await request(app).post('/api/auth/register')
    .send({ role, name: email, email, password: 'password-123', ...extra });
  return { id: res.body.user.id, token: res.body.token };
}

beforeAll(async () => {
  await assertTestDatabase(pool);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
  const location = { lat: 30.9, lng: 75.8 };
  restaurant = await register('restaurant', 'r1@example.com', { location });
  rival = await register('restaurant', 'r2@example.com', { location });
  customer = await register('customer', 'c1@example.com');
  stranger = await register('customer', 'c2@example.com');
});

afterAll(async () => {
  await pool.end();
  await redis.quit();
});

const menuPath = () => `/api/restaurants/${restaurant.id}/menu`;
const order = (itemId, key) => request(app).post('/api/orders').set(auth(customer)).set('Idempotency-Key', key)
  .send({ restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: 1 }], delivery: { lat: 30.91, lng: 75.81 } });

test('browse restaurants, then edit and remove menu items', async () => {
  const item = (await request(app).post(menuPath()).set(auth(restaurant)).send({ name: 'Idli', price: 60 })).body;
  expect((await request(app).get('/api/restaurants')).status).toBe(401);
  const list = await request(app).get('/api/restaurants').set(auth(customer));
  expect(list.body.restaurants.find((r) => r.id === restaurant.id).menu_item_count).toBe(1);
  expect(JSON.stringify(list.body)).not.toContain('password');

  const path = `${menuPath()}/${item.id}`;
  expect((await request(app).patch(path).set(auth(rival)).send({ price: 1 })).status).toBe(403);
  expect((await request(app).patch(path).set(auth(restaurant)).send({})).status).toBe(400);
  expect((await request(app).patch(path).set(auth(restaurant)).send({ price: 75 })).body).toMatchObject({ name: 'Idli', price: '75.00' });
  // A rival cannot reach the item through its own restaurant ID either.
  expect((await request(app).delete(`/api/restaurants/${rival.id}/menu/${item.id}`).set(auth(rival))).status).toBe(404);

  expect((await order(item.id, 'before-delete')).status).toBe(201);
  expect((await request(app).delete(path).set(auth(restaurant))).body.is_available).toBe(false);
  expect((await request(app).get(menuPath()).set(auth(customer))).body.items).toHaveLength(0);
  expect((await order(item.id, 'after-delete')).status).toBe(400);
});

test('order lists are scoped to the caller, and cancelling a paid order flags a refund', async () => {
  const item = (await request(app).post(menuPath()).set(auth(restaurant)).send({ name: 'Vada', price: 40 })).body;
  const { id } = (await order(item.id, 'refund')).body;
  const ids = async (user, query = '') => (await request(app).get(`/api/orders${query}`).set(auth(user))).body.orders.map((o) => o.id);
  expect(await ids(customer)).toContain(id);
  expect(await ids(restaurant, '?status=PLACED')).toContain(id);
  expect(await ids(stranger)).toEqual([]);
  expect(await ids(rival)).toEqual([]);
  expect((await request(app).get('/api/orders?status=LOST').set(auth(customer))).status).toBe(400);

  await pool.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [id]);
  const events = [];
  const stop = trackingBus.subscribeOrder(id, (e) => events.push(e.event));
  const cancelled = await request(app).post(`/api/orders/${id}/status`).set(auth(customer)).send({ status: 'CANCELLED' });
  stop();
  expect(cancelled.body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_PENDING' });
  expect(events).toEqual(['order_status', 'payment_status']);
});

test('X-Signature with a timestamp pays an order; stale or forged ones do not', async () => {
  const item = (await request(app).post(menuPath()).set(auth(restaurant)).send({ name: 'Poha', price: 50 })).body;
  const { id } = (await order(item.id, 'x-signature')).body;
  const raw = JSON.stringify({ event_id: 'evt_x_sig', order_id: id, type: 'payment.succeeded', amount: 50 });
  const pay = (ageSeconds, secret = SECRET) => {
    const t = Math.floor(Date.now() / 1000) - ageSeconds;
    const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    return request(app).post('/api/payments/webhook').set('Content-Type', 'application/json')
      .set('X-Signature', `t=${t},v1=${v1}`).send(raw);
  };
  expect((await pay(600)).body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');
  expect((await pay(0, 'wrong-secret')).status).toBe(401);
  expect((await pay(0)).body).toMatchObject({ applied: true, payment_status: 'PAID' });
});

test('tracking keeps an event published while the snapshot is being read', async () => {
  const item = (await request(app).post(menuPath()).set(auth(restaurant)).send({ name: 'Upma', price: 45 })).body;
  const { id } = (await order(item.id, 'race')).body;
  const query = pool.query.bind(pool);
  let reads = 0;
  const spy = jest.spyOn(pool, 'query').mockImplementation(async (...args) => {
    const result = await query(...args);
    // The second order read builds the snapshot; publish right after it.
    if (String(args[0]).includes('json_agg') && ++reads === 2) {
      trackingBus.emitOrderEvent(id, 'order_status', { order_id: id, status: 'MARKER' });
    }
    return result;
  });
  const server = app.listen(0);
  try {
    const body = await new Promise((resolve, reject) => {
      const req = http.get({ port: server.address().port, path: `/api/orders/${id}/track`, headers: auth(customer) }, (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
          if (text.includes('MARKER')) {
            req.destroy();
            resolve(text);
          }
        });
      });
      req.on('error', reject);
      setTimeout(() => reject(new Error('event was lost')), 2000).unref();
    });
    expect(body.indexOf('event: snapshot')).toBeLessThan(body.indexOf('MARKER'));
  } finally {
    spy.mockRestore();
    server.closeAllConnections();
    server.close();
  }
});
