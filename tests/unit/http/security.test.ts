import type { HealthChecks } from '../../../src/api/health.routes.js';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLogger } from '../../../src/platform/logging/logger.js';
import { addressKey } from '../../../src/platform/security/rate-limiter.js';
import { testConfig } from '../../support/config.js';
import { defineTestRoute, fakeUser, unitApp } from '../../support/http.js';

const base = { method: 'get', tag: 'Test', summary: 'Test', response: z.unknown() } as const;
const routes = [
  defineTestRoute({ ...base, path: '/ip', access: 'public', handler: ({ req }) => ({ data: req.ip }) }),
  defineTestRoute({ ...base, path: '/me', access: 'signed-in', handler: ({ auth }) => ({ data: auth.userId }) }),
  defineTestRoute({
    ...base,
    path: '/refund',
    access: { permission: 'things.refund', recentMfa: true },
    handler: () => ({ data: 'ok' }),
  }),
];
const versions = [{ name: 'v1', routes }] as const;

describe('security headers', () => {
  it('sends strict headers and hides the framework', async () => {
    const res = await request(unitApp({ versions })).get('/api/v1/ip').expect(200);
    expect(res.headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none';frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
    });
    expect(res.headers).not.toHaveProperty('x-powered-by');
    expect(res.headers).not.toHaveProperty('strict-transport-security');
  });

  it('allows listed web origins only', async () => {
    const app = unitApp({ versions });
    const allowed = await request(app).get('/api/v1/ip').set('Origin', 'https://app.test');
    const other = await request(app).get('/api/v1/ip').set('Origin', 'https://app.test.evil.com');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.test');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    expect(other.headers).not.toHaveProperty('access-control-allow-origin');
  });
});

describe('changes asked for by another website [ISO 8.26]', () => {
  const post = defineTestRoute({
    method: 'post',
    path: '/things',
    summary: 'Test',
    tag: 'Test',
    access: 'public',
    response: z.unknown(),
    handler: () => ({ data: 'done' }),
  });
  const send = (headers: Record<string, string>, deployed = false) =>
    request(unitApp({ versions: [{ name: 'v1', routes: [post] }], config: { ...testConfig(), deployed } }))
      .post('/api/v1/things')
      .set(headers);
  /** What a phone sends for a socket when it uses the API on a developer's PC. */
  const phone = { Origin: 'http://192.168.1.5:4000', Host: '192.168.1.5:4000' };

  it('are refused', async () => {
    expect((await send({})).status).toBe(200);
    expect((await send({ Origin: 'https://app.test' })).status).toBe(200);
    expect((await send({ Origin: 'http://localhost:4000' })).status).toBe(200);
    for (const [name, value] of [
      ['Origin', 'https://evil.test'],
      ['Origin', 'null'],
      ['Sec-Fetch-Site', 'cross-site'],
    ] as const) {
      expect((await send({ [name]: value })).body, value).toMatchObject({ code: 'ORIGIN_NOT_ALLOWED' });
    }
  });

  it('may come from the address that was asked itself, but only on your own PC', async () => {
    expect((await send(phone)).status).toBe(200);
    expect((await send({ ...phone, Origin: 'http://192.168.1.6:4000' })).status).toBe(403);
    expect((await send(phone, true)).status).toBe(403);
  });
});

describe('client address', () => {
  const ask = (env: Record<string, string>) =>
    request(unitApp({ versions, config: testConfig(env) }))
      .get('/api/v1/ip')
      .set('X-Forwarded-For', '203.0.113.9');

  it('ignores X-Forwarded-For unless a proxy is set', async () => {
    expect((await ask({ TRUST_PROXY: 'none' })).body).not.toMatchObject({ data: '203.0.113.9' });
    expect((await ask({ TRUST_PROXY: 'loopback' })).body).toMatchObject({ data: '203.0.113.9' });
  });

  it('groups IPv6 addresses by /56 and unwraps IPv4', () => {
    expect(addressKey('2001:db8:1:22ff::1')).toBe(addressKey('2001:db8:1:2200:ffff:1:2:3'));
    expect(addressKey('2001:db8:1:2300::1')).not.toBe(addressKey('2001:db8:1:2200::1'));
    expect([addressKey('::ffff:10.0.0.1'), addressKey('10.0.0.1'), addressKey(undefined)]).toEqual([
      '10.0.0.1',
      '10.0.0.1',
      'unknown',
    ]);
  });
});

describe('access rules [ISO 5.15] [ISO 8.3]', () => {
  const asks = (path: string, user: ReturnType<typeof fakeUser> | null) =>
    request(unitApp({ versions, user })).get(`/api/v1${path}`);
  const refunder = (mfaAt: Date | null) => fakeUser({ permissions: new Set(['things.refund']), mfaAt });

  it('needs a login, then the permission, then a recent MFA check', async () => {
    expect((await asks('/me', null)).status).toBe(401);
    expect((await asks('/me', fakeUser())).status).toBe(200);
    expect((await asks('/refund', fakeUser())).body).toMatchObject({ code: 'FORBIDDEN' });
    expect((await asks('/refund', refunder(null))).body).toMatchObject({ code: 'MFA_REQUIRED' });
    expect((await asks('/refund', refunder(new Date(Date.now() - 301_000)))).body).toMatchObject({
      code: 'MFA_REQUIRED',
    });
    expect((await asks('/refund', refunder(new Date()))).status).toBe(200);
  });
});

describe('access log [ISO 8.15]', () => {
  it('records the outcome without link signatures', async () => {
    const lines: string[] = [];
    const logger = createLogger({ name: 't', level: 'info' }, { write: (line: string) => void lines.push(line) });
    await request(unitApp({ versions, logger })).get('/api/v1/nothing?sig=LEAK').set('X-Client', 'shop/1.2.0');
    await request(unitApp({ logger })).get('/health/live');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('LEAK');
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ status: 404, code: 'NOT_FOUND', client: 'shop/1.2.0' });
  });
});

describe('health', () => {
  const down = () => Promise.reject(new Error('down'));
  const up: HealthChecks = {
    database: () => Promise.resolve(),
    redis: () => Promise.resolve(),
    worker: () => Promise.resolve({ here: 'abc', any: 'abc' }),
  };
  const ready = (checks: Partial<HealthChecks>) =>
    request(unitApp({ logger: pino({ level: 'silent' }), checks: { ...up, ...checks } })).get('/health/ready');

  it('is ready, degraded or unavailable', async () => {
    expect((await ready({}).expect(200)).body).toMatchObject({ status: 'ok', commit: 'local' });
    expect((await ready({ redis: down }).expect(200)).body).toMatchObject({
      status: 'degraded',
      checks: { redis: 'down' },
    });
    expect((await ready({ database: down }).expect(503)).body).toMatchObject({ status: 'unavailable' });
  });

  it('names the build of the worker, and stays ready without one', async () => {
    expect((await ready({}).expect(200)).body).toMatchObject({ workerCommit: 'abc', checks: { worker: 'ok' } });
    const alone = await ready({ worker: down }).expect(200);
    expect(alone.body).toMatchObject({ status: 'ok', workerCommit: null, checks: { worker: 'down' } });
    // With several servers, a deploy must not count the worker of another one.
    const elsewhere = await ready({ worker: () => Promise.resolve({ here: null, any: 'def' }) }).expect(200);
    expect(elsewhere.body).toMatchObject({ workerCommit: null, checks: { worker: 'ok' } });
  });

  it('shows no details to callers from outside', async () => {
    const res = await ready({}).set('X-Forwarded-For', '203.0.113.9');
    expect(res.body).toEqual({ status: 'ok' });
  });
});
