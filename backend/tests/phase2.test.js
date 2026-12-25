const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { signToken } = require('../src/middleware/auth');
const { assertTestDatabase } = require('./database-safety');

const app = createApp({ enableEval: true });

beforeAll(async () => {
  await assertTestDatabase(pool);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
});

afterAll(async () => {
  await pool.end();
  await redis.quit();
});

describe('Phase 2 order management', () => {
  let actors;
  let customerToken;
  let restaurantToken;
  let otherRestaurantToken;
  let riderToken;
  let adminToken;
  let menuItemId;

  beforeAll(async () => {
    const response = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 2,
      customers: 2,
      near: { lat: 30.9, lng: 75.8 },
      rider_capacity: 2,
    });
    actors = response.body;
    customerToken = actors.customers[0].token;
    restaurantToken = actors.restaurants[0].token;
    otherRestaurantToken = actors.restaurants[1].token;
    riderToken = actors.riders[0].token;

    const menu = await pool.query(
      `INSERT INTO menu_items (restaurant_id, name, price, is_available)
       VALUES ($1, 'Pizza', 250, true) RETURNING id`,
      [actors.restaurants[0].id],
    );
    menuItemId = menu.rows[0].id;

    const admin = await pool.query(
      `INSERT INTO users (role, name, email)
       VALUES ('admin', 'Admin', 'phase2-admin@example.com') RETURNING id, role`,
    );
    adminToken = signToken(admin.rows[0]);
  });

  function auth(token) {
    return { Authorization: `Bearer ${token}` };
  }

  test('creates once for an idempotency key and replays it', async () => {
    const body = {
      restaurant_id: actors.restaurants[0].id,
      items: [{ menu_item_id: menuItemId, quantity: 2 }],
      delivery_lat: 30.91,
      delivery_lng: 75.81,
    };
    const created = await request(app).post('/api/orders').set(auth(customerToken))
      .set('Idempotency-Key', 'phase2-create').send(body);
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('PLACED');

    const replay = await request(app).post('/api/orders').set(auth(customerToken))
      .set('Idempotency-Key', 'phase2-create').send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(created.body.id);

    const reused = await request(app).post('/api/orders').set(auth(customerToken))
      .set('Idempotency-Key', 'phase2-create')
      .send({ ...body, delivery_lat: 30.92 });
    expect(reused.status).toBe(409);
  });

  test('restricts order access and status changes', async () => {
    const body = {
      restaurant_id: actors.restaurants[0].id,
      items: [{ menu_item_id: menuItemId, quantity: 1 }],
      delivery: { lat: 30.91, lng: 75.81 },
    };
    const created = await request(app).post('/api/orders').set(auth(customerToken))
      .set('Idempotency-Key', 'auth-order').send(body);
    expect(created.status).toBe(201);

    const otherCustomerGet = await request(app).get(`/api/orders/${created.body.id}`)
      .set(auth(actors.customers[1].token));
    expect(otherCustomerGet.status).toBe(403);

    const wrongRestaurant = await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(otherRestaurantToken)).send({ status: 'ACCEPTED' });
    expect(wrongRestaurant.status).toBe(403);

    const unpaid = await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(restaurantToken)).send({ status: 'ACCEPTED' });
    expect(unpaid.status).toBe(409);
    expect(unpaid.body.error.code).toBe('PAYMENT_REQUIRED');

    await pool.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [created.body.id]);
    const accepted = await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(restaurantToken)).send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
  });

  test('rejects invalid transitions and enforces the remaining lifecycle', async () => {
    const body = {
      restaurant_id: actors.restaurants[0].id,
      items: [{ menu_item_id: menuItemId, quantity: 1 }],
      delivery_lat: 30.91,
      delivery_lng: 75.81,
    };
    const created = await request(app).post('/api/orders').set(auth(customerToken))
      .set('Idempotency-Key', 'lifecycle-order').send(body);
    expect(created.status).toBe(201);

    const invalid = await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(restaurantToken)).send({ status: 'READY' });
    expect(invalid.status).toBe(409);

    await pool.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [created.body.id]);
    await pool.query("UPDATE orders SET rider_id = $1 WHERE id = $2", [actors.riders[0].id, created.body.id]);
    expect((await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(restaurantToken)).send({ status: 'ACCEPTED' })).status).toBe(200);
    expect((await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(restaurantToken)).send({ status: 'READY' })).status).toBe(200);
    expect((await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(riderToken)).send({ status: 'PICKED_UP' })).status).toBe(200);
    expect((await request(app).post(`/api/orders/${created.body.id}/status`)
      .set(auth(riderToken)).send({ status: 'DELIVERED' })).status).toBe(200);

    const get = await request(app).get(`/api/orders/${created.body.id}`).set(auth(customerToken));
    expect(get.status).toBe(200);
    expect(get.body.events.length).toBeGreaterThanOrEqual(5);
  });

  test('allows customer and admin cancellation with appropriate rules', async () => {
    const create = () => request(app).post('/api/orders').set(auth(customerToken))
      .set('Idempotency-Key', `cancel-${Date.now()}-${Math.random()}`)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ menu_item_id: menuItemId, quantity: 1 }],
        delivery_lat: 30.91,
        delivery_lng: 75.81,
      });
    const customerOrder = await create();
    expect((await request(app).post(`/api/orders/${customerOrder.body.id}/status`)
      .set(auth(customerToken)).send({ status: 'CANCELLED' })).status).toBe(200);

    const adminOrder = await create();
    expect((await request(app).post(`/api/orders/${adminOrder.body.id}/status`)
      .set(auth(adminToken)).send({ status: 'CANCELLED' })).status).toBe(200);
  });
});
