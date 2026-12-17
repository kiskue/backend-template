import { Redis } from 'ioredis';
import type { AppConfig } from './config/config.js';
import type { Logger } from './logging/logger.js';

/**
 * The connection used while answering requests. When Redis is down, commands fail at once instead
 * of waiting, so each caller can decide to continue without it or to answer 503.
 */
export async function connectRedis(config: AppConfig, logger: Logger): Promise<Redis> {
  const redis = new Redis(config.redis.url, {
    keyPrefix: `${config.redis.prefix}:`,
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 5000,
    commandTimeout: 2000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5000),
  });
  let down = false;
  redis.on('error', (error: Error) => {
    if (!down) logger.error({ err: error }, 'Redis is not reachable');
    down = true;
  });
  redis.on('ready', () => {
    if (down) logger.info('Redis is reachable again');
    down = false;
  });
  // The API still starts without Redis. Login and payments answer 503 until it is back.
  await redis.connect().catch(() => undefined);
  return redis;
}
