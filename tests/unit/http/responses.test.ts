import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../../../src/platform/errors.js';
import { createLogger } from '../../../src/platform/logging/logger.js';
import { defineTestRoute, unitApp } from '../../support/http.js';
import { until } from '../../support/jobs.js';

const base = { tag: 'Test', access: 'public', response: z.unknown() } as const;
const app = unitApp({
  versions: [
    {
      name: 'v1',
      routes: [
        defineTestRoute({
          ...base,
          method: 'post',
          path: '/echo',
          summary: 'Echo',
          status: 201,
          query: z.strictObject({ limit: z.coerce.number().max(100).optional() }),
          body: z.strictObject({ name: z.string().max(10), address: z.strictObject({ city: z.string() }).optional() }),
          response: z.object({ name: z.string(), at: z.date() }),
          handler: ({ body }) => ({ message: 'Created', data: { ...body, at: new Date(0), passwordHash: 'LEAK' } }),
        }),
        defineTestRoute({
          ...base,
          method: 'get',
          path: '/crash',
          summary: 'Crash',
          handler: () => {
            throw new Error('LEAK: SELECT * FROM users');
          },
        }),
        defineTestRoute({ ...base, method: 'get', path: '/things/:id', summary: 'One', handler: () => ({ data: 1 }) }),
        defineTestRoute({
          ...base,
          method: 'get',
          path: '/limited',
          summary: 'Limited',
          handler: () => {
            throw new AppError(429, 'RATE_LIMITED', 'Slow down', { headers: { 'Retry-After': '7' } });
          },
        }),
        defineTestRoute({
          ...base,
          method: 'get',
          path: '/duplicate',
          summary: 'Duplicate',
          handler: () => {
            throw Object.assign(new Error("Duplicate entry 'LEAK'"), { code: 'ER_DUP_ENTRY' });
          },
        }),
      ],
    },
  ],
});
const echo = () => request(app).post('/api/v1/echo');

describe('the access log [ISO 8.15]', () => {
  it('has one line per request, without what somebody searched for or the key in a link', async () => {
    const lines: string[] = [];
    const logger = createLogger({ name: 'test', level: 'info' }, { write: (line: string) => void lines.push(line) });
    const logged = unitApp({ logger, versions: [{ name: 'v1', routes: [] }] });
    await request(logged).get('/api/v1/nowhere?search=juan%40example.com&limit=5&sig=abc&flag').expect(404);
    await request(logged).get('/health/live').expect(200);
    await until(() => lines.length > 0, 'a line');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      msg: 'Request',
      method: 'GET',
      path: '/api/v1/nowhere?search&limit&sig&flag',
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});

describe('responses', () => {
  it('sends the success format and only the listed fields [ISO 8.12]', async () => {
    const res = await echo().send({ name: 'Peña 👍🏽' }).expect(201);
    expect(res.body).toEqual({
      success: true,
      message: 'Created',
      data: { name: 'Peña 👍🏽', at: '1970-01-01T00:00:00.000Z' },
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('hides the details of unexpected errors [ISO 8.12]', async () => {
    const res = await request(app).get('/api/v1/crash').expect(500);
    expect(res.text).not.toContain('LEAK');
    expect(res.body).toMatchObject({ success: false, code: 'INTERNAL_ERROR', error: {} });
    expect((res.body as { requestId: string }).requestId).toBe(res.headers['x-request-id']);
  });

  it('keeps extra headers such as Retry-After', async () => {
    const res = await request(app).get('/api/v1/limited').expect(429);
    expect(res.headers['retry-after']).toBe('7');
  });

  it('answers 409 for a duplicate without repeating the value', async () => {
    const res = await request(app).get('/api/v1/duplicate').expect(409);
    expect(res.text).not.toContain('LEAK');
    expect(res.body).toMatchObject({ code: 'ALREADY_EXISTS' });
  });
});

describe('validation [ISO 8.28]', () => {
  it('names every wrong, missing and unknown field', async () => {
    const res = await echo()
      .query({ limit: 5 })
      .send({ role: 'admin', address: { zip: 1 } })
      .expect(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((res.body as { errors: unknown }).errors).toEqual(
      expect.arrayContaining([
        { field: 'name', message: 'This field is required' },
        { field: 'role', message: 'This field is not allowed' },
        { field: 'address.city', message: 'This field is required' },
        { field: 'address.zip', message: 'This field is not allowed' },
      ]),
    );
  });

  it('checks the query too', async () => {
    const res = await echo().query({ limit: 5000 }).send({ name: 'a' }).expect(400);
    expect(res.body).toMatchObject({ errors: [{ field: 'limit' }] });
  });

  it.each([
    ['application/json', '{"name":', 400, 'INVALID_JSON'],
    ['application/json', JSON.stringify({ name: 'x'.repeat(110_000) }), 413, 'BODY_TOO_LARGE'],
    ['text/plain', 'name=a', 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ['application/x-www-form-urlencoded', 'name=a', 415, 'UNSUPPORTED_MEDIA_TYPE'],
  ])('refuses a bad %s body', async (type, body, status, code) => {
    const res = await echo().set('Content-Type', type).send(body).expect(status);
    expect(res.body).toMatchObject({ success: false, code });
  });

  it('ignores attempts to change object prototypes', async () => {
    await echo().set('Content-Type', 'application/json').send('{"name":"a","__proto__":{"admin":true}}');
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });

  it('answers 400 for a broken address', async () => {
    await request(app).get('/api/v1/things/%E0%A4%A').expect(400);
  });
});
