const env = require('./config/env');
const logger = require('./lib/logger');
const redis = require('./lib/redis');
const { pool } = require('./db/pool');
const migrate = require('./db/migrate');
const createApp = require('./app');

async function main() {
  await migrate();
  const server = createApp().listen(env.PORT, () => logger.info(`Listening on ${env.PORT}`));

  const shutdown = () => {
    server.close(async () => {
      await Promise.allSettled([pool.end(), redis.quit()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.fatal({ err }, 'Startup failed');
  process.exit(1);
});
