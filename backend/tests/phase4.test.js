const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { assertTestDatabase } = require('./database-safety');
const { RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey } = require('../src/modules/riders/riders.service');
const { dispatchOrder, expirePendingOffers } = require('../src/modules/dispatch/dispatch.service');

const app = createApp({ enableEval: true });
const auth = (token) => ({ Authorization: `Bearer ${token}` });

describe('M4 Automatic Rider Dispatch', () => {
  let nearRider;
  let midRider;
  let farRider;
  let offlineRider;
  let busyRider;
  let restaurant;
  let customer;
  let menuItemId;
  const restaurantLocation = { lat: 30.9, lng: 75.8 };

  async function createReadyOrder(keySuffix) {
    const created = await request(app)
      .post('/api/orders')
      .set(auth(customer.token))
      .set('Idempotency-Key', `m4-${keySuffix}-${Date.now()}-${Math.random()}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItemId, quantity: 1 }],
        delivery_lat: 30.92,
        delivery_lng: 75.82,
      });
    expect(created.status).toBe(201);
    const orderId = created.body.id;

    await pool.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [orderId]);
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);

    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    return ready.body;
  }

  async function resetRiders() {
    await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY);
    await pool.query("UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE status = 'PENDING'");
    await pool.query('UPDATE riders SET active_count = 0, is_online = false, last_ping_at = NULL');
  }

  async function setLocation(rider, lat, lng) {
    const res = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set(auth(rider.token))
      .send({ lat, lng });
    expect(res.status).toBe(200);
  }

  beforeAll(async () => {
    await assertTestDatabase(pool);
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate();
    await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY);

    const { body } = await request(app).post('/api/eval/actors').send({
      riders: 5,
      restaurants: 1,
      customers: 1,
      near: restaurantLocation,
      rider_capacity: 1,
    });
    [nearRider, midRider, farRider, offlineRider, busyRider] = body.riders;
    [restaurant] = body.restaurants;
    [customer] = body.customers;

    // Pin restaurant to exact coordinates so distance checks are deterministic.
    await pool.query('UPDATE restaurants SET lat = $1, lng = $2 WHERE user_id = $3', [
      restaurantLocation.lat, restaurantLocation.lng, restaurant.id,
    ]);

    const menu = await pool.query(
      `INSERT INTO menu_items (restaurant_id, name, price, is_available)
       VALUES ($1, 'Pasta', 300, true) RETURNING id`,
      [restaurant.id],
    );
    menuItemId = menu.rows[0].id;
  });

  afterAll(async () => {
    const riders = [nearRider, midRider, farRider, offlineRider, busyRider].filter(Boolean);
    await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, ...riders.map((r) => riderMetaKey(r.id)));
    await pool.end();
    await redis.quit();
  });

  test('auto-dispatches READY order to nearest eligible rider, skipping offline/busy/out-of-radius riders', async () => {
    await resetRiders();
    // Closest physically, but offline (>60s stale ping).
    await setLocation(offlineRider, 30.9001, 75.8001);
    await pool.query("UPDATE riders SET last_ping_at = now() - interval '90 seconds' WHERE user_id = $1", [offlineRider.id]);

    // Very close, but already at full capacity (1/1).
    await setLocation(busyRider, 30.9002, 75.8002);
    await pool.query('UPDATE riders SET active_count = 1 WHERE user_id = $1', [busyRider.id]);

    // Outside 10km radius (~55km away).
    await setLocation(farRider, 31.4, 75.8);

    // Eligible riders inside radius.
    await setLocation(midRider, 30.92, 75.8);    // ~2.2km
    await setLocation(nearRider, 30.905, 75.8);  // ~0.55km

    const order = await createReadyOrder('nearest');
    expect(order.events.some((e) => e.type === 'DISPATCH_OFFERED')).toBe(true);

    const nearOffers = await request(app).get(`/api/riders/${nearRider.id}/offers`).set(auth(nearRider.token));
    expect(nearOffers.status).toBe(200);
    expect(nearOffers.body.offers).toHaveLength(1);
    expect(nearOffers.body.offers[0].order_id).toBe(order.id);
    expect(nearOffers.body.offers[0].status).toBe('PENDING');

    const expiresInMs = new Date(nearOffers.body.offers[0].expires_at).getTime() - Date.now();
    expect(expiresInMs).toBeGreaterThan(20_000);
    expect(expiresInMs).toBeLessThanOrEqual(31_000);

    // Ensure no other rider received an offer.
    const midOffers = await request(app).get(`/api/riders/${midRider.id}/offers`).set(auth(midRider.token));
    expect(midOffers.body.offers).toHaveLength(0);
  });

  test('records DISPATCH_NO_RIDER when no eligible riders are available', async () => {
    await resetRiders();
    const order = await createReadyOrder('no-rider');
    expect(order.rider_id).toBeNull();
    expect(order.events.some((e) => e.type === 'DISPATCH_NO_RIDER')).toBe(true);
  });

  test('falls back to next nearest eligible rider on rejection and prevents accepting rejected offer', async () => {
    await resetRiders();
    await setLocation(nearRider, 30.905, 75.8);
    await setLocation(midRider, 30.915, 75.8);

    const order = await createReadyOrder('reject-fallback');
    const offer1 = (await request(app).get(`/api/riders/${nearRider.id}/offers`).set(auth(nearRider.token))).body.offers[0];
    expect(offer1.order_id).toBe(order.id);

    // Cross-rider reject blocked.
    const forbiddenReject = await request(app)
      .post(`/api/riders/${nearRider.id}/offers/${offer1.id}/reject`)
      .set(auth(midRider.token));
    expect(forbiddenReject.status).toBe(403);

    const rejected = await request(app)
      .post(`/api/riders/${nearRider.id}/offers/${offer1.id}/reject`)
      .set(auth(nearRider.token));
    expect(rejected.status).toBe(200);
    expect(rejected.body.offer.status).toBe('REJECTED');
    expect(rejected.body.fallback.dispatched).toBe(true);
    expect(rejected.body.fallback.offer.rider_id).toBe(midRider.id);

    const acceptRejected = await request(app)
      .post(`/api/riders/${nearRider.id}/offers/${offer1.id}/accept`)
      .set(auth(nearRider.token));
    expect(acceptRejected.status).toBe(409);

    const midOffers = (await request(app).get(`/api/riders/${midRider.id}/offers`).set(auth(midRider.token))).body.offers;
    expect(midOffers).toHaveLength(1);
    expect(midOffers[0].order_id).toBe(order.id);

    const orderAfter = await request(app).get(`/api/orders/${order.id}`).set(auth(customer.token));
    const eventTypes = orderAfter.body.events.map((e) => e.type);
    expect(eventTypes).toContain('DISPATCH_REJECTED');
    expect(eventTypes.filter((t) => t === 'DISPATCH_OFFERED').length).toBeGreaterThanOrEqual(2);
  });

  test('expires overdue offers and falls back to the next eligible rider', async () => {
    await resetRiders();
    await setLocation(nearRider, 30.905, 75.8);
    await setLocation(midRider, 30.915, 75.8);

    const order = await createReadyOrder('expiry-fallback');
    const offer1 = (await request(app).get(`/api/riders/${nearRider.id}/offers`).set(auth(nearRider.token))).body.offers[0];

    await pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [offer1.id]);
    const expired = await expirePendingOffers();
    expect(expired.map((o) => o.id)).toContain(offer1.id);

    // Accepting expired offer fails cleanly.
    const lateAccept = await request(app)
      .post(`/api/riders/${nearRider.id}/offers/${offer1.id}/accept`)
      .set(auth(nearRider.token));
    expect(lateAccept.status).toBe(409);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

    // Fallback offered the order to midRider.
    const midOffers = (await request(app).get(`/api/riders/${midRider.id}/offers`).set(auth(midRider.token))).body.offers;
    expect(midOffers.some((o) => o.order_id === order.id)).toBe(true);
  });

  test('prevents duplicate acceptance, duplicate assignment and concurrent capacity overflow', async () => {
    await resetRiders();
    await setLocation(nearRider, 30.905, 75.8);

    const order1 = await createReadyOrder('concurrency-1');
    const offer1 = (await request(app).get(`/api/riders/${nearRider.id}/offers`).set(auth(nearRider.token))).body.offers[0];

    // Two concurrent accepts of the exact same offer -> exactly one succeeds.
    const race = await Promise.all([
      request(app).post(`/api/riders/${nearRider.id}/offers/${offer1.id}/accept`).set(auth(nearRider.token)),
      request(app).post(`/api/riders/${nearRider.id}/offers/${offer1.id}/accept`).set(auth(nearRider.token)),
    ]);
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);

    const riderRow = await pool.query('SELECT active_count FROM riders WHERE user_id = $1', [nearRider.id]);
    expect(riderRow.rows[0].active_count).toBe(1);

    // Concurrent dispatch calls for the same READY unassigned order create at most one pending offer.
    await setLocation(midRider, 30.915, 75.8);
    const created = await request(app)
      .post('/api/orders')
      .set(auth(customer.token))
      .set('Idempotency-Key', `m4-concurrent-dispatch-${Date.now()}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItemId, quantity: 1 }],
        delivery_lat: 30.92,
        delivery_lng: 75.82,
      });
    await pool.query("UPDATE orders SET payment_status = 'PAID', status = 'READY' WHERE id = $1", [created.body.id]);
    await Promise.all([dispatchOrder(created.body.id), dispatchOrder(created.body.id), dispatchOrder(created.body.id)]);
    const pendingOffers = await pool.query(
      "SELECT id FROM offers WHERE order_id = $1 AND status = 'PENDING'",
      [created.body.id],
    );
    expect(pendingOffers.rows).toHaveLength(1);

    // Capacity overflow protection: if another PENDING offer already existed for nearRider (now at 1/1), accepting fails.
    const order2 = await request(app)
      .post('/api/orders')
      .set(auth(customer.token))
      .set('Idempotency-Key', `m4-cap-${Date.now()}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItemId, quantity: 1 }],
        delivery_lat: 30.92,
        delivery_lng: 75.82,
      });
    await pool.query("UPDATE orders SET payment_status = 'PAID', status = 'READY' WHERE id = $1", [order2.body.id]);
    const forcedOffer = await pool.query(
      "INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', now() + interval '30s') RETURNING id",
      [order2.body.id, nearRider.id],
    );
    const overCap = await request(app)
      .post(`/api/riders/${nearRider.id}/offers/${forcedOffer.rows[0].id}/accept`)
      .set(auth(nearRider.token));
    expect(overCap.status).toBe(409);
    expect(overCap.body.error.code).toBe('RIDER_AT_CAPACITY');

    // Completing order1 releases rider capacity back to 0.
    expect((await request(app).post(`/api/orders/${order1.id}/status`).set(auth(nearRider.token)).send({ status: 'PICKED_UP' })).status).toBe(200);
    expect((await request(app).post(`/api/orders/${order1.id}/status`).set(auth(nearRider.token)).send({ status: 'DELIVERED' })).status).toBe(200);
    const afterDelivery = await pool.query('SELECT active_count FROM riders WHERE user_id = $1', [nearRider.id]);
    expect(afterDelivery.rows[0].active_count).toBe(0);
  });
});
