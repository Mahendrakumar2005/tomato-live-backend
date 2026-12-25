const http = require('node:http');
const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { trackingBus } = require('../src/lib/events');
const { assertTestDatabase } = require('./database-safety');
const { RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey } = require('../src/modules/riders/riders.service');

const app = createApp({ enableEval: true, sseHeartbeatMs: 120 });
const auth = (token) => ({ Authorization: `Bearer ${token}` });

function openSseStream(port, path, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        let buffer = '';
        const chunks = [];
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          chunks.push(chunk);
        });
        resolve({
          status: res.statusCode,
          headers: res.headers,
          getBuffer: () => buffer,
          getChunks: () => chunks,
          close: () => new Promise((done) => {
            req.destroy();
            res.destroy();
            setTimeout(done, 50);
          }),
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for SSE condition');
}

describe('M5 Live Order Tracking (SSE)', () => {
  let server;
  let port;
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

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    port = server.address().port;

    const { body } = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 30.9, lng: 75.8 },
      rider_capacity: 2,
    });
    [customer1, customer2] = body.customers;
    [restaurant] = body.restaurants;
    [rider] = body.riders;

    const menu = await pool.query(
      `INSERT INTO menu_items (restaurant_id, name, price, is_available)
       VALUES ($1, 'Burger', 180, true) RETURNING id`,
      [restaurant.id],
    );
    menuItemId = menu.rows[0].id;

    const created = await request(app)
      .post('/api/orders')
      .set(auth(customer1.token))
      .set('Idempotency-Key', 'm5-order-1')
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItemId, quantity: 1 }],
        delivery_lat: 30.91,
        delivery_lng: 75.81,
      });
    expect(created.status).toBe(201);
    orderId = created.body.id;
  });

  afterAll(async () => {
    if (rider) {
      await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey(rider.id));
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pool.end();
    await redis.quit();
  });

  test('rejects unauthenticated and unauthorized tracking requests', async () => {
    const noAuth = await request(app).get(`/api/orders/${orderId}/track`);
    expect(noAuth.status).toBe(401);

    const otherCustomer = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set(auth(customer2.token));
    expect(otherCustomer.status).toBe(403);

    const badId = await request(app)
      .get('/api/orders/not-a-uuid/track')
      .set(auth(customer1.token));
    expect(badId.status).toBe(400);
  });

  test('streams snapshot, heartbeat, order status and rider location updates and cleans up on disconnect', async () => {
    const stream = await openSseStream(port, `/api/orders/${orderId}/track`, customer1.token);
    expect(stream.status).toBe(200);
    expect(stream.headers['content-type']).toContain('text/event-stream');

    await waitFor(() => stream.getBuffer().includes('event: snapshot'));
    expect(stream.getBuffer()).toContain(`"order_id":"${orderId}"`);
    expect(stream.getBuffer()).toContain('"status":"PLACED"');
    expect(stream.getBuffer()).toContain('"eta_minutes":');
    expect(stream.getBuffer()).toContain('"distance_km":');

    // Verify periodic heartbeat comment arrives.
    await waitFor(() => stream.getBuffer().includes(': heartbeat '));

    // Confirm another customer cannot receive events by trying to subscribe.
    const unauthorizedStream = await openSseStream(port, `/api/orders/${orderId}/track`, customer2.token);
    expect(unauthorizedStream.status).toBe(403);
    await unauthorizedStream.close();

    // Update rider online & assign order, then trigger status + location updates.
    await pool.query("UPDATE orders SET payment_status = 'PAID', rider_id = $1 WHERE id = $2", [rider.id, orderId]);
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);

    await waitFor(() => stream.getBuffer().includes('event: order_status') && stream.getBuffer().includes('"to_status":"ACCEPTED"'));

    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);

    const loc = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set(auth(rider.token))
      .send({ lat: 30.905, lng: 75.805 });
    expect(loc.status).toBe(200);

    await waitFor(() => stream.getBuffer().includes('event: rider_location') && stream.getBuffer().includes('30.905'));
    expect(stream.getBuffer()).toContain('"basis":"haversine"');

    expect(trackingBus.listenerCount(`order:${orderId}`)).toBe(1);

    // Disconnect and confirm listener cleanup.
    await stream.close();
    await waitFor(() => trackingBus.listenerCount(`order:${orderId}`) === 0);
  });
});
