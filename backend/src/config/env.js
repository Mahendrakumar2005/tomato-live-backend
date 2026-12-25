require('dotenv').config({ quiet: true });
const { z } = require('zod');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  ENABLE_EVAL_ENDPOINTS: z.enum(['true', 'false']).default('false'),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(10),
  DISPATCH_OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  DISPATCH_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).optional(),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  SSE_HEARTBEAT_MS: z.coerce.number().int().positive().default(15000),
  AI_PROVIDER: z.enum(['none', 'openai', 'gemini']).default('none'),
  AI_API_KEY: z.string().min(1).optional(),
  AI_MODEL: z.string().min(1).optional(),
  AI_BASE_URL: z.string().url().optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  throw new Error(`Invalid environment configuration:\n${problems.join('\n')}`);
}

module.exports = parsed.data;
