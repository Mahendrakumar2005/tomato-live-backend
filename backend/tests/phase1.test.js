const request = require('supertest');
const jwt = require('jsonwebtoken');
const express = require('express');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { authenticate, requireRole, signToken } = require('../src/middleware/auth');
const { errorHandler } = require('../src/middleware/errorHandler');
const { assertTestDatabase } = require('./database-safety');

const app = createApp({ enableEval: true });
const customer = { role: 'customer', name: 'Asha', email: 'asha@example.com', password: 'correct-horse' };
const actorsBody = { riders: 3, restaurants: 2, customers: 2, near: { lat: 30.9, lng: 75.8 }, rider_capacity: 2 };

beforeAll(async () => {
  await assertTestDatabase(pool);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
});
afterAll(async () => {
  await pool.end();
  await redis.quit();
});

describe('authentication', () => {
  test('registers, hashes the password, logs in and reads /me', async () => {
    const created = await request(app).post('/api/auth/register').send(customer);
    expect(created.status).toBe(201);
    expect(created.body.user).not.toHaveProperty('password_hash');

    const { rows } = await pool.query('SELECT password_hash FROM users WHERE email = $1', [customer.email]);
    expect(rows[0].password_hash).not.toContain(customer.password);

    const login = await request(app).post('/api/auth/login').send({ email: 'ASHA@example.com', password: customer.password });
    expect(login.status).toBe(200);
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.token}`);
    expect(me.body.user.role).toBe('customer');
  });

  test('two simultaneous registrations with one email create one account', async () => {
    const body = { ...customer, email: 'race@example.com' };
    const results = await Promise.all([1, 2].map(() => request(app).post('/api/auth/register').send(body)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  test('rejects wrong passwords and unknown emails identically', async () => {
    const wrong = await request(app).post('/api/auth/login').send({ email: customer.email, password: 'nope' });
    const unknown = await request(app).post('/api/auth/login').send({ email: 'x@example.com', password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  test('nobody can register as admin', async () => {
    const res = await request(app).post('/api/auth/register').send({ ...customer, email: 'a@example.com', role: 'admin' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('rejects missing, forged and unsigned tokens', async () => {
    const forged = jwt.sign({ role: 'admin' }, 'some-other-secret', { subject: 'x' });
    const unsigned = jwt.sign({ role: 'admin' }, null, { subject: 'x', algorithm: 'none' });
    for (const header of ['', `Bearer ${forged}`, `Bearer ${unsigned}`]) {
      const res = await request(app).get('/api/auth/me').set('Authorization', header);
      expect(res.status).toBe(401);
    }
  });

  test('role guard blocks the wrong role', async () => {
    const guarded = express();
    guarded.get('/admin', authenticate, requireRole('admin'), (req, res) => res.json({}));
    guarded.use(errorHandler);
    const call = (role) => request(guarded).get('/admin').set('Authorization', `Bearer ${signToken({ id: 'u', role })}`);
    expect((await call('rider')).status).toBe(403);
    expect((await call('admin')).status).toBe(200);
  });
});

describe('POST /api/eval/actors', () => {
  test('returns the exact contract', async () => {
    const res = await request(app).post('/api/eval/actors').send(actorsBody);
    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(2);
    expect(res.body.riders[0]).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 2 });
    expect(jwt.decode(res.body.riders[0].token)).toMatchObject({ role: 'rider', sub: res.body.riders[0].id });
  });

  test('does not exist when the flag is off', async () => {
    const res = await request(createApp({ enableEval: false })).post('/api/eval/actors').send(actorsBody);
    expect(res.status).toBe(404);
  });

  test('refuses oversized requests', async () => {
    const res = await request(app).post('/api/eval/actors').send({ ...actorsBody, riders: 100000 });
    expect(res.status).toBe(400);
  });
});

describe('operations', () => {
  test('health reports both stores', async () => {
    const res = await request(app).get('/health');
    expect(res.body).toEqual({ status: 'ok', postgres: 'up', redis: 'up' });
  });
  test('serves docs', async () => {
    expect((await request(app).get('/docs/')).status).toBe(200);
  });
  test('uses one error format for bad JSON and unknown routes', async () => {
    const bad = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{');
    expect(bad.body.error.code).toBe('INVALID_JSON');
    expect((await request(app).get('/nope')).body.error.code).toBe('NOT_FOUND');
  });
});

describe('database safety constraints', () => {
  let ids;
  beforeAll(async () => {
    const { body } = await request(app).post('/api/eval/actors').send({ ...actorsBody, riders: 2, rider_capacity: 1 });
    ids = { rider: body.riders[0].id, rider2: body.riders[1].id, restaurant: body.restaurants[0].id, customer: body.customers[0].id };
    const { rows } = await pool.query(
      'INSERT INTO orders (customer_id, restaurant_id, total) VALUES ($1, $2, 100) RETURNING id',
      [ids.customer, ids.restaurant],
    );
    ids.order = rows[0].id;
  });

  test('a rider cannot exceed capacity, even with concurrent updates', async () => {
    const bump = () => pool.query('UPDATE riders SET active_count = active_count + 1 WHERE user_id = $1', [ids.rider]);
    const results = await Promise.allSettled([bump(), bump(), bump()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  test('an order cannot have two pending offers', async () => {
    const offer = (rider) =>
      pool.query("INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30s')", [ids.order, rider]);
    const results = await Promise.allSettled([offer(ids.rider), offer(ids.rider2)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  test('an unpaid order cannot become ACCEPTED', async () => {
    await expect(pool.query("UPDATE orders SET status = 'ACCEPTED' WHERE id = $1", [ids.order])).rejects.toMatchObject({
      constraint: 'paid_before_acceptance',
    });
  });
});
