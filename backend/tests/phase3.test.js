const request = require('supertest');
const createApp = require('../src/app');
const migrate = require('../src/db/migrate');
const redis = require('../src/lib/redis');
const { pool } = require('../src/db/pool');
const { signToken } = require('../src/middleware/auth');
const { assertTestDatabase } = require('./database-safety');
const {
  RIDER_GEO_KEY,
  RIDER_LAST_SEEN_KEY,
  riderMetaKey,
  markStaleRidersOffline,
} = require('../src/modules/riders/riders.service');

const app = createApp({ enableEval: true });
const auth = (token) => ({ Authorization: `Bearer ${token}` });

describe('M3 Rider GPS Tracking', () => {
  let rider1;
  let rider2;
  let customer;
  let restaurant;
  let adminToken;

  beforeAll(async () => {
    await assertTestDatabase(pool);
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate();
    await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY);

    const { body } = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 30.9, lng: 75.8 },
      rider_capacity: 2,
    });
    [rider1, rider2] = body.riders;
    [customer] = body.customers;
    [restaurant] = body.restaurants;

    const admin = await pool.query(
      `INSERT INTO users (role, name, email)
       VALUES ('admin', 'Phase3 Admin', 'phase3-admin@example.com') RETURNING id, role`,
    );
    adminToken = signToken(admin.rows[0]);
  });

  afterAll(async () => {
    if (rider1 && rider2) {
      await redis.del(RIDER_GEO_KEY, RIDER_LAST_SEEN_KEY, riderMetaKey(rider1.id), riderMetaKey(rider2.id));
    }
    await pool.end();
    await redis.quit();
  });

  test('stores valid coordinates in Redis GEO, hash, last_seen and PostgreSQL', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set(auth(rider1.token))
      .send({ lat: 30.901, lng: 75.8573 });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      rider_id: rider1.id,
      lat: 30.901,
      lng: 75.8573,
      is_online: true,
      geo_indexed: true,
    });
    expect(Number.isFinite(Date.parse(res.body.updated_at))).toBe(true);

    const geoPos = await redis.geopos(RIDER_GEO_KEY, rider1.id);
    expect(geoPos[0]).toBeTruthy();
    expect(Number(geoPos[0][0])).toBeCloseTo(75.8573, 3);
    expect(Number(geoPos[0][1])).toBeCloseTo(30.901, 3);

    const meta = await redis.hgetall(riderMetaKey(rider1.id));
    expect(Number(meta.lat)).toBeCloseTo(30.901, 5);
    expect(Number(meta.lng)).toBeCloseTo(75.8573, 5);
    expect(meta.updated_at).toBe(res.body.updated_at);

    const score = await redis.zscore(RIDER_LAST_SEEN_KEY, rider1.id);
    expect(Number(score)).toBeGreaterThan(0);

    const dbRow = await pool.query('SELECT is_online, last_ping_at FROM riders WHERE user_id = $1', [rider1.id]);
    expect(dbRow.rows[0].is_online).toBe(true);
    expect(dbRow.rows[0].last_ping_at).toBeTruthy();
  });

  test('handles polar latitude gracefully without Redis GEO crash', async () => {
    const res = await request(app)
      .post(`/api/riders/${rider2.id}/location`)
      .set(auth(rider2.token))
      .send({ lat: 90, lng: 0 });

    expect(res.status).toBe(200);
    expect(res.body.geo_indexed).toBe(false);
    expect(res.body.is_online).toBe(true);
  });

  test('rejects invalid coordinates', async () => {
    const invalidPayloads = [
      { lat: 91, lng: 75.8 },
      { lat: -91, lng: 75.8 },
      { lat: 30.9, lng: 181 },
      { lat: 30.9, lng: -181 },
      { lat: '30.9', lng: 75.8 },
      { lat: 30.9 },
      {},
    ];
    for (const payload of invalidPayloads) {
      const res = await request(app)
        .post(`/api/riders/${rider1.id}/location`)
        .set(auth(rider1.token))
        .send(payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  test('enforces authentication, role and cross-rider authorization', async () => {
    const unauth = await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .send({ lat: 30.9, lng: 75.8 });
    expect(unauth.status).toBe(401);

    const asCustomer = await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set(auth(customer.token))
      .send({ lat: 30.9, lng: 75.8 });
    expect(asCustomer.status).toBe(403);

    const asRestaurant = await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set(auth(restaurant.token))
      .send({ lat: 30.9, lng: 75.8 });
    expect(asRestaurant.status).toBe(403);

    const crossRider = await request(app)
      .post(`/api/riders/${rider2.id}/location`)
      .set(auth(rider1.token))
      .send({ lat: 30.9, lng: 75.8 });
    expect(crossRider.status).toBe(403);

    const crossRead = await request(app)
      .get(`/api/riders/${rider2.id}/location`)
      .set(auth(rider1.token));
    expect(crossRead.status).toBe(403);

    const adminRead = await request(app)
      .get(`/api/riders/${rider1.id}/location`)
      .set(auth(adminToken));
    expect(adminRead.status).toBe(200);
    expect(adminRead.body.rider_id).toBe(rider1.id);
  });

  test('detects riders as offline after 60 seconds without updates', async () => {
    await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set(auth(rider1.token))
      .send({ lat: 30.902, lng: 75.858 });

    await pool.query(
      "UPDATE riders SET last_ping_at = now() - interval '61 seconds' WHERE user_id = $1",
      [rider1.id],
    );

    const res = await request(app)
      .get(`/api/riders/${rider1.id}/location`)
      .set(auth(rider1.token));
    expect(res.status).toBe(200);
    expect(res.body.is_online).toBe(false);

    const dbAfter = await pool.query('SELECT is_online FROM riders WHERE user_id = $1', [rider1.id]);
    expect(dbAfter.rows[0].is_online).toBe(false);

    const geoAfter = await redis.geopos(RIDER_GEO_KEY, rider1.id);
    expect(geoAfter[0]).toBeNull();

    // Also verify batch sweeper marks stale riders offline
    await request(app)
      .post(`/api/riders/${rider2.id}/location`)
      .set(auth(rider2.token))
      .send({ lat: 30.905, lng: 75.859 });
    await pool.query(
      "UPDATE riders SET last_ping_at = now() - interval '65 seconds' WHERE user_id = $1",
      [rider2.id],
    );
    const swept = await markStaleRidersOffline(60);
    expect(swept).toContain(rider2.id);
  });

  test('handles Redis errors safely without leaking internals', async () => {
    const spy = jest.spyOn(redis, 'multi').mockImplementationOnce(() => ({
      geoadd() { return this; },
      zrem() { return this; },
      hset() { return this; },
      zadd() { return this; },
      async exec() { throw new Error('ECONNREFUSED redis://internal-secret:6379'); },
    }));

    try {
      const res = await request(app)
        .post(`/api/riders/${rider1.id}/location`)
        .set(auth(rider1.token))
        .send({ lat: 30.901, lng: 75.8573 });

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(JSON.stringify(res.body)).not.toContain('internal-secret');
      expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    } finally {
      spy.mockRestore();
    }
  });
});
