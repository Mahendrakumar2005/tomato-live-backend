const { Pool } = require('pg');
const env = require('../config/env');
const logger = require('../lib/logger');

const pool = new Pool({ connectionString: env.DATABASE_URL, max: 20 });

// Without this handler a dropped idle connection would crash the process.
pool.on('error', (err) => logger.error({ err }, 'Idle PostgreSQL client error'));

/** Run fn inside one transaction: commit on success, roll back on any error. */
async function withTransaction(fn) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackError) => {
      broken = rollbackError; // discard the connection instead of reusing it
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

module.exports = { pool, withTransaction };
