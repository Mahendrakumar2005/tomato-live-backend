require('dotenv').config({ quiet: true });

const url = process.env.TEST_DATABASE_URL;
// The test suites may reset schema objects, so only allow a clearly named test database.
if (!url) {
  throw new Error('Set TEST_DATABASE_URL to a dedicated database ending in _test');
}
let parsedUrl;
try {
  parsedUrl = new URL(url);
} catch {
  throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL URL');
}
if (parsedUrl.protocol !== 'postgres:') {
  throw new Error('TEST_DATABASE_URL must use the postgres:// protocol');
}
const host = parsedUrl.hostname.toLowerCase();
if (host !== 'localhost' && host !== '127.0.0.1') {
  throw new Error('TEST_DATABASE_URL host must be localhost or 127.0.0.1');
}
if (parsedUrl.port !== '5433') {
  throw new Error('TEST_DATABASE_URL port must be 5433');
}
const databaseName = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, '').split('/')[0]);
if (!databaseName.endsWith('_test')) {
  throw new Error('Set TEST_DATABASE_URL to a database whose name ends in _test');
}
if (databaseName !== 'tomato_live_test') {
  throw new Error('TEST_DATABASE_URL database must be tomato_live_test');
}
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: url,
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
  JWT_SECRET: 'test-only-secret-that-is-long-enough-000000',
});
