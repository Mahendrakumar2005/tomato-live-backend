const Redis = require('ioredis');
const env = require('../config/env');
const logger = require('./logger');

const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
redis.on('error', (err) => logger.error({ err }, 'Redis error'));

module.exports = redis;
