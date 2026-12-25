const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { assertTestDatabase } = require('./database-safety');
const { RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey } = require('../src/modules/riders/riders.service');
const { dispatchOrder } = require('../src/modules/dispatch/dispatch.service');

const app = createApp({ enableEval: true });
const auth = (token) => ({ Authorization: `Bearer ${token}` });

async function runBatched(items, batchSize, worker) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    results.push(...(await Promise.all(slice.map(worker))));
  }
  return results;
}

describe('100-rider / 300-order concurrency evaluation', () => {
  let riders = [];
  let restaurants = [];
  let customers = [];
  let menuByRestaurant = new Map();

  beforeAll(async () => {
    await assertTestDatabase(pool);
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate();
    await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY);

    const { body } = await request(app).post('/api/eval/actors').send({
      riders: 100,
      restaurants: 10,
      customers: 30,
      near: { lat: 30.9, lng: 75.8 },
      rider_capacity: 2, // 200 total concurrent slots for 300 orders -> tests saturation cleanly.
    });
    riders = body.riders;
    restaurants = body.restaurants;
    customers = body.customers;

    // Seed one menu item per restaurant.
    for (const r of restaurants) {
      const m = await pool.query(
        "INSERT INTO menu_items (restaurant_id, name, price, is_available) VALUES ($1, 'Combo', 199, true) RETURNING id",
        [r.id],
      );
      menuByRestaurant.set(r.id, m.rows[0].id);
    }

    // Place all 100 riders online within ~2km of the restaurants using real API calls.
    await runBatched(riders, 25, async (rider, idx) => {
      const lat = 30.9 + ((idx % 10) - 5) * 0.002;
      const lng = 75.8 + (Math.floor(idx / 10) - 5) * 0.002;
      const res = await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set(auth(rider.token))
        .send({ lat, lng });
      expect(res.status).toBe(200);
    });
  }, 60_000);

  afterAll(async () => {
    if (riders.length > 0) {
      await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, ...riders.map((r) => riderMetaKey(r.id)));
    }
    await pool.end();
    await redis.quit();
  });

  test('dispatches 300 concurrent orders across 100 riders (capacity 2) with zero capacity or duplicate violations', async () => {
    const orderIndices = Array.from({ length: 300 }, (_, i) => i);

    // 1. Create 300 orders concurrently (in batches of 25 to avoid ephemeral port exhaustion).
    const orderIds = await runBatched(orderIndices, 25, async (i) => {
      const customer = customers[i % customers.length];
      const restaurant = restaurants[i % restaurants.length];
      const res = await request(app)
        .post('/api/orders')
        .set(auth(customer.token))
        .set('Idempotency-Key', `scale-order-${i}`)
        .send({
          restaurant_id: restaurant.id,
          items: [{ menu_item_id: menuByRestaurant.get(restaurant.id), quantity: 1 }],
          delivery_lat: 30.91,
          delivery_lng: 75.81,
        });
      expect(res.status).toBe(201);
      return res.body.id;
    });
    expect(new Set(orderIds).size).toBe(300);

    // 2. Mark all 300 orders PAID and ACCEPTED, then READY concurrently to trigger dispatch.
    await pool.query("UPDATE orders SET payment_status = 'PAID', status = 'READY' WHERE id = ANY($1::uuid[])", [orderIds]);

    // First wave: 200 concurrent dispatches across 100 riders (capacity 2 => 200 slots).
    const dispatchResults = await runBatched(orderIds, 25, (orderId) => dispatchOrder(orderId));
    const offeredCount = dispatchResults.filter((r) => r.dispatched).length;
    expect(offeredCount).toBeGreaterThan(0);
    expect(offeredCount).toBeLessThanOrEqual(200);

    // 3. Concurrently accept all pending offers across all 100 riders.
    const pendingOffers = (await pool.query("SELECT id, rider_id, order_id FROM offers WHERE status = 'PENDING'")).rows;
    const riderTokenById = new Map(riders.map((r) => [r.id, r.token]));

    const acceptResults = await runBatched(pendingOffers, 25, async (offer) => {
      const res = await request(app)
        .post(`/api/riders/${offer.rider_id}/offers/${offer.id}/accept`)
        .set(auth(riderTokenById.get(offer.rider_id)));
      return res.status;
    });
    expect(acceptResults.every((s) => s === 200 || s === 409)).toBe(true);

    // 4. Verify core concurrency invariants strictly against PostgreSQL.
    const capCheck = (await pool.query(
      'SELECT COUNT(*)::int AS violations FROM riders WHERE active_count < 0 OR active_count > capacity',
    )).rows[0];
    expect(capCheck.violations).toBe(0);

    const dupPending = (await pool.query(
      `SELECT COUNT(*)::int AS dups FROM (
         SELECT order_id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING COUNT(*) > 1
       ) t`,
    )).rows[0];
    expect(dupPending.dups).toBe(0);

    const dupAccepted = (await pool.query(
      `SELECT COUNT(*)::int AS dups FROM (
         SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
       ) t`,
    )).rows[0];
    expect(dupAccepted.dups).toBe(0);

    const pendingOverCap = (await pool.query(
      `SELECT COUNT(*)::int AS over_cap
         FROM riders r
        WHERE r.active_count + (
          SELECT COUNT(*)::int FROM offers p
           WHERE p.rider_id = r.user_id AND p.status = 'PENDING' AND p.expires_at > now()
        ) > r.capacity`,
    )).rows[0];
    expect(pendingOverCap.over_cap).toBe(0);

    const assignedOrders = (await pool.query(
      'SELECT COUNT(*)::int AS cnt FROM orders WHERE rider_id IS NOT NULL',
    )).rows[0].cnt;
    const totalActive = (await pool.query(
      'SELECT COALESCE(SUM(active_count), 0)::int AS total FROM riders',
    )).rows[0].total;
    const acceptedOffers = (await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM offers WHERE status = 'ACCEPTED'",
    )).rows[0].cnt;

    expect(assignedOrders).toBe(totalActive);
    expect(assignedOrders).toBe(acceptedOffers);
    expect(assignedOrders).toBeLessThanOrEqual(200);
    expect(assignedOrders).toBe(offeredCount);

    // Remaining unassigned orders cleanly exceed total fleet capacity (100 * 2 = 200).
    const unassigned = 300 - assignedOrders;
    expect(unassigned).toBeGreaterThanOrEqual(100);
  }, 60_000);
});
