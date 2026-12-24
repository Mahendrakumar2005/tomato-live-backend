const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const pinoHttp = require('pino-http');
const swaggerUi = require('swagger-ui-express');

const env = require('./config/env');
const logger = require('./lib/logger');
const redis = require('./lib/redis');
const { pool } = require('./db/pool');
const openapi = require('./docs/openapi');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const authRoutes = require('./modules/auth/auth.routes');
const evalRoutes = require('./modules/eval/eval.routes');

function createApp({ enableEval = env.ENABLE_EVAL_ENDPOINTS === 'true' } = {}) {
  const app = express();

  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGINS.split(',').map((o) => o.trim()) }));
  app.use(pinoHttp({ logger }));
  // Note: the payment webhook (Phase 4) must be mounted ABOVE this line,
  // because signature checks need the raw, unparsed body.
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', async (req, res) => {
    const check = (promise) => promise.then(() => 'up', () => 'down');
    const [postgres, cache] = await Promise.all([check(pool.query('SELECT 1')), check(redis.ping())]);
    const healthy = postgres === 'up' && cache === 'up';
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', postgres, redis: cache });
  });

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
  app.use('/api/auth', authRoutes);
  if (enableEval) app.use('/api/eval', evalRoutes);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = createApp;
