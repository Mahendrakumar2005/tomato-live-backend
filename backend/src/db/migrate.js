const fs = require('node:fs/promises');
const path = require('node:path');
const { pool, withTransaction } = require('./pool');

const DIR = path.join(__dirname, 'migrations');

/** Apply every .sql file that has not run yet, in filename order. */
async function migrate() {
  return withTransaction(async (client) => {
    // Stops two instances that boot together from migrating at once.
    await client.query('SELECT pg_advisory_xact_lock(727274)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
    );
    const applied = [];
    for (const file of (await fs.readdir(DIR)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      await client.query(await fs.readFile(path.join(DIR, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      applied.push(file);
    }
    return applied;
  });
}

module.exports = migrate;

if (require.main === module) {
  migrate()
    .then((applied) => console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Up to date'))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
