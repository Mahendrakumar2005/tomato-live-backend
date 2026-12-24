// Usage: ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run create-admin
const { z } = require('zod');
const { pool } = require('../db/pool');
const redis = require('../lib/redis');
const { register } = require('../modules/auth/auth.service');

async function main() {
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = z
    .object({
      ADMIN_EMAIL: z.string().trim().toLowerCase().pipe(z.email()),
      ADMIN_PASSWORD: z.string().min(12).max(72),
    })
    .parse(process.env);
  await register({ role: 'admin', name: 'Admin', email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  console.log(`Admin created: ${ADMIN_EMAIL}`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => Promise.allSettled([pool.end(), redis.quit()]));
