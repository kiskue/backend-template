import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { connectRedis } from '../../../src/platform/redis.js';
import { type Limit, RateLimiter } from '../../../src/platform/security/rate-limiter.js';
import { testConfig } from '../../support/config.js';

const logger = pino({ level: 'silent' });
const connect = (url: string, name = 'limits') => connectRedis(testConfig({ APP_NAME: name, REDIS_URL: url }), logger);
const limit: Limit = { name: 'test', max: 3, windowSeconds: 1, whenUnavailable: 'refuse' };

describe('rate limits [ISO 8.5]', () => {
  let redis: Awaited<ReturnType<typeof connect>>;
  beforeAll(async () => {
    redis = await connect(inject('servers').redisUrl);
  });
  afterAll(() => redis.disconnect());

  it('counts exactly, also when requests arrive together', async () => {
    const limiter = new RateLimiter(redis);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => limiter.consume(limit, 'together')));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
    const refused = results.find((result) => result.status === 'rejected');
    expect(refused?.reason).toMatchObject({ status: 429, code: 'RATE_LIMITED', headers: { 'Retry-After': '1' } });
  });

  it('keeps keys apart, can be reset, and starts again after the window', async () => {
    const limiter = new RateLimiter(redis);
    for (let i = 0; i < 3; i += 1) await limiter.consume(limit, 'a');
    await expect(limiter.consume(limit, 'a')).rejects.toMatchObject({ status: 429 });
    await expect(limiter.consume(limit, 'b')).resolves.toBeUndefined();
    await limiter.reset(limit, 'a');
    await expect(limiter.consume(limit, 'a')).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    for (let i = 0; i < 3; i += 1) await limiter.consume(limit, 'a');
  });

  it('can take an event back, and reports a blocked key once, however long the attack goes on', async () => {
    const limiter = new RateLimiter(redis);
    const longer = { ...limit, windowSeconds: 60 };
    const key = randomUUID();
    let reports = 0;
    const consume = () => limiter.consume(longer, key, () => Promise.resolve(void (reports += 1)));
    for (let i = 0; i < 3; i += 1) await consume();
    await limiter.refund(longer, key);
    await consume();
    expect(reports).toBe(0);
    for (let i = 0; i < 5; i += 1) await expect(consume()).rejects.toMatchObject({ status: 429 });
    expect(reports).toBe(1);
  });

  it('knows what happens for the first time', async () => {
    const limiter = new RateLimiter(redis);
    const key = randomUUID();
    expect([await limiter.isFirst('alert', key, 60), await limiter.isFirst('alert', key, 60)]).toEqual([true, false]);
  });
});

describe('when Redis is down', () => {
  it('answers at once: general limits let requests through, sensitive ones refuse', async () => {
    const redis = await connect('redis://127.0.0.1:1');
    const limiter = new RateLimiter(redis);
    const started = performance.now();
    await expect(limiter.consume({ ...limit, whenUnavailable: 'allow' }, 'x')).resolves.toBeUndefined();
    await expect(limiter.consume(limit, 'x')).rejects.toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    await expect(limiter.refund(limit, 'x')).resolves.toBeUndefined();
    expect(await limiter.isFirst('alert', 'x', 60), 'one alert too many is better than none').toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
    redis.disconnect();
  });
});
