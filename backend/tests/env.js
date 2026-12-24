require('dotenv').config({ quiet: true });

const url = process.env.TEST_DATABASE_URL;
// The tests drop the whole schema, so refuse anything not clearly a test database.
if (!url || !new URL(url).pathname.endsWith('_test')) {
  throw new Error('Set TEST_DATABASE_URL to a database whose name ends in _test');
}
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: url,
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
  JWT_SECRET: 'test-only-secret-that-is-long-enough-000000',
});
