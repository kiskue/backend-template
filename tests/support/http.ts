import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { createHttpApp, type HttpAppDeps } from '../../src/app/http-app.js';
import { Providers } from '../../src/modules/payments/providers.js';
import { type AuthContext, routeFactory } from '../../src/platform/http/route.js';
import { RateLimiter } from '../../src/platform/security/rate-limiter.js';
import { testConfig } from './config.js';

/** Behaves like a Redis that is down, which general limits let through. */
export const brokenRedis = {
  eval: () => Promise.reject(new Error('down')),
  del: () => Promise.reject(new Error('down')),
} as unknown as Redis;

export const defineTestRoute = routeFactory<'things.read' | 'things.refund', object>();

export const fakeUser = (changes: Partial<AuthContext> = {}): AuthContext => ({
  userId: 'user-1',
  sessionId: 'session-1',
  client: 'mobile',
  permissions: new Set(),
  mfaAt: null,
  mfaSetupNeeded: false,
  tokenExpiresAt: new Date(Date.now() + 600_000),
  ...changes,
});

/** The Express app without a database, for testing how HTTP itself behaves. */
export function unitApp(changes: Partial<HttpAppDeps<object>> & { user?: AuthContext | null } = {}) {
  const { user = null, ...deps } = changes;
  return createHttpApp<object>({
    config: testConfig(),
    logger: pino({ level: 'silent' }),
    limiter: new RateLimiter(brokenRedis),
    auth: { authenticate: () => Promise.resolve(user) },
    checks: {
      database: () => Promise.resolve(),
      redis: () => Promise.resolve(),
      worker: () => Promise.resolve({ here: 'v1', any: 'v1' }),
    },
    publicKeys: () => ({ keys: [] }),
    uploads: { read: () => Promise.reject(new Error('No files in this test')) },
    idempotency: { once: async (_request, work) => ({ ...(await work('new')), again: false }) },
    storage: {} as HttpAppDeps<object>['storage'],
    providers: new Providers([]),
    paymentEvents: { receive: () => Promise.reject(new Error('No webhooks in this test')) },
    slides: { receive: () => Promise.reject(new Error('No webhooks in this test')) },
    services: {},
    versions: [],
    ...deps,
  });
}
