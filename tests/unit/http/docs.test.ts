import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { testConfig } from '../../support/config.js';
import { unitApp } from '../../support/http.js';

const docs = (settings: Record<string, string>) =>
  request(unitApp({ config: testConfig(settings), versions: [{ name: 'v1', routes: [] }] }));

describe('the API docs', () => {
  it('have the name that people see', async () => {
    const answer = await docs({ APP_NAME: 'my-shop', APP_TITLE: "Nena's Shop" }).get('/docs/v1.json').expect(200);
    expect(answer.body).toMatchObject({ info: { title: "Nena's Shop", version: 'v1' } });
  });

  it('only run their own scripts [ISO 8.26]', async () => {
    const { headers, text } = await docs({}).get('/docs/v1/').expect(200).expect('Content-Type', /html/);
    expect(text).toContain('swagger-ui');
    const policy = headers['content-security-policy'];
    expect(policy).toContain("default-src 'self';");
    // Without a rule of their own, scripts follow the one above. So inline scripts don't run either.
    expect(policy).not.toContain('script-src');
  });

  it('are gone when they are switched off', async () => {
    await docs({ API_DOCS: 'off' }).get('/docs/v1/').expect(404);
    await docs({ API_DOCS: 'off' }).get('/docs/v1.json').expect(404);
  });
});
