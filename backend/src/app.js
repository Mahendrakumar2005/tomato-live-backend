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
const orderRoutes = require('./modules/orders/orders.routes');
const restaurantRoutes = require('./modules/restaurants/restaurants.routes');
const riderRoutes = require('./modules/riders/riders.routes');
const paymentRoutes = require('./modules/payments/payments.routes');
const supportRoutes = require('./modules/support/support.routes');

function createApp({
  enableEval = env.ENABLE_EVAL_ENDPOINTS === 'true',
  sseHeartbeatMs = env.SSE_HEARTBEAT_MS,
  webhookSecret,
  webhookToleranceSeconds = env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
  aiConfig = null,
} = {}) {
  const app = express();
  app.set('sseHeartbeatMs', sseHeartbeatMs);
  app.set('webhookSecret', webhookSecret);
  app.set('webhookToleranceSeconds', webhookToleranceSeconds);
  app.set('aiConfig', aiConfig);

  if (env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
  }
  const allowedOrigins = env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  }));
  app.use(pinoHttp({ logger }));
  // Payment webhook must stay above express.json() so HMAC verification reads the exact raw body.
  app.use('/api/payments', express.raw({ type: ['application/json', 'application/*+json'], limit: '100kb' }), paymentRoutes);
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', async (req, res) => {
    const check = (promise) => promise.then(() => 'up', () => 'down');
    const [postgres, cache] = await Promise.all([check(pool.query('SELECT 1')), check(redis.ping())]);
    const healthy = postgres === 'up' && cache === 'up';
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', postgres, redis: cache });
  });

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
  app.use('/api/auth', authRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/restaurants', restaurantRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/support', supportRoutes);
  if (enableEval) app.use('/api/eval', evalRoutes);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = createApp;
