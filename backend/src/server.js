const env = require('./config/env');
const logger = require('./lib/logger');
const redis = require('./lib/redis');
const { pool } = require('./db/pool');
const migrate = require('./db/migrate');
const createApp = require('./app');
const { startDispatchSweeper } = require('./modules/dispatch/dispatch.service');

async function main() {
  await migrate();
  const app = createApp();
  const sweeper = startDispatchSweeper();
  const server = app.listen(env.PORT, () => logger.info(`Listening on ${env.PORT}`));

  const shutdown = () => {
    clearInterval(sweeper);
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
