import { isIPv6 } from 'node:net';
import type { Redis } from 'ioredis';
import { AppError, unavailable } from '../errors.js';

export interface Limit {
  /** Short name used in the Redis key. */
  name: string;
  max: number;
  windowSeconds: number;
  /** What to do when Redis can't be reached. Login and payments use 'refuse'. */
  whenUnavailable: 'allow' | 'refuse';
}

export const tooManyRequests = (retryAfter: number) =>
  new AppError(429, 'RATE_LIMITED', 'Too many requests. Please try again later', {
    error: { retryAfter },
    headers: { 'Retry-After': String(retryAfter) },
  });

// Counting and setting the expiry must be one step, or a crash in between would block the key forever.
const COUNT = `
local count = redis.call('INCRBY', KEYS[1], ARGV[2])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {count, ttl}`;

/** Counts events per key in Redis, so every process shares the same limits. */
export class RateLimiter {
  constructor(private readonly redis: Redis) {}

  /**
   * Counts one event, or an amount. Throws 429 once the limit is passed. `onFirstRefusal` runs once per window,
   * so recording an attack can't be used to fill the database.
   */
  async consume(limit: Limit, key: string, onFirstRefusal?: () => Promise<void>, amount = 1): Promise<void> {
    const state = await this.count(limit, key, amount);
    if (!state || state.count <= limit.max) return;
    if (state.count - amount <= limit.max) await onFirstRefusal?.();
    throw tooManyRequests(Math.ceil(state.ttlMs / 1000));
  }

  /** Takes one event back, for example an attempt that turned out to be a correct password. */
  async refund(limit: Limit, key: string): Promise<void> {
    await this.count({ ...limit, whenUnavailable: 'allow' }, key, -1);
  }

  /** True the first time in `seconds`, and also when Redis can't remember. */
  async isFirst(name: string, key: string, seconds: number): Promise<boolean> {
    const state = await this.count({ name, max: 1, windowSeconds: seconds, whenUnavailable: 'allow' }, key, 1);
    return !state || state.count === 1;
  }

  /** Forgets earlier events, for example after a successful login. */
  async reset(limit: Limit, key: string): Promise<void> {
    await this.redis.del(this.keyOf(limit, key)).catch(() => undefined);
  }

  private keyOf(limit: Limit, key: string): string {
    return `limit:${limit.name}:${key}`;
  }

  private async count(limit: Limit, key: string, by: number): Promise<{ count: number; ttlMs: number } | undefined> {
    try {
      const reply = await this.redis.eval(COUNT, 1, this.keyOf(limit, key), limit.windowSeconds * 1000, by);
      const [count, ttlMs] = reply as [number, number];
      return { count, ttlMs };
    } catch (error) {
      if (limit.whenUnavailable === 'refuse') throw unavailable(undefined, error);
      return undefined;
    }
  }
}

/** One key per IPv4 address or IPv6 /56, since one IPv6 customer controls a whole block. */
export function addressKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (!isIPv6(ip)) return ip;
  const [head = '', tail = ''] = (ip.split('%')[0] ?? '').split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  const prefix = groups.slice(0, 4).map((group) => Number.parseInt(group, 16) || 0);
  prefix[3] = (prefix[3] ?? 0) & 0xff00;
  return `${prefix.map((group) => group.toString(16)).join(':')}::/56`;
}
