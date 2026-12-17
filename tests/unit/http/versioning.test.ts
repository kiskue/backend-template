import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineTestRoute, unitApp } from '../../support/http.js';

const route = defineTestRoute({
  method: 'get',
  path: '/things',
  summary: 'List things',
  tag: 'Things',
  access: 'public',
  response: z.array(z.string()),
  handler: () => ({ data: ['a'] }),
});
const day = 86_400_000;
const past = new Date(Date.now() - day);
const future = new Date(Date.now() + day);

describe('API versions', () => {
  it('serves several versions side by side', async () => {
    const app = unitApp({
      versions: [
        { name: 'v1', routes: [route] },
        { name: 'v2', routes: [route] },
      ],
    });
    const res = await request(app).get('/api/v1/things').expect(200);
    expect(res.headers).not.toHaveProperty('deprecation');
    await request(app).get('/api/v2/things').expect(200);
  });

  it('explains a missing or unknown version', async () => {
    const app = unitApp({ versions: [{ name: 'v1', routes: [route] }] });
    for (const path of ['/api/v9/things', '/api/things']) {
      const res = await request(app).get(path).expect(404);
      expect(res.body).toMatchObject({ code: 'API_VERSION_UNKNOWN', error: { supported: ['v1'] } });
    }
    const res = await request(app).get('/api/v1/nothing').expect(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('announces the end of a version with the standard headers', async () => {
    const guide = 'https://docs.test/v2';
    const app = unitApp({
      versions: [{ name: 'v1', routes: [route], deprecatedAt: past, sunsetAt: future, guide }],
    });
    const res = await request(app).get('/api/v1/things').expect(200);
    expect(res.headers).toMatchObject({
      deprecation: `@${Math.floor(past.getTime() / 1000)}`,
      sunset: future.toUTCString(),
      link: `<${guide}>; rel="deprecation"; type="text/html"`,
    });
  });

  it('answers 410 after the sunset date, so old apps can ask for an update', async () => {
    const app = unitApp({ versions: [{ name: 'v1', routes: [route], deprecatedAt: past, sunsetAt: past }] });
    const res = await request(app).get('/api/v1/things').expect(410);
    expect(res.body).toMatchObject({ success: false, code: 'API_VERSION_RETIRED' });
  });
});
