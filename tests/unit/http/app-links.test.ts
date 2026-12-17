import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { testConfig } from '../../support/config.js';
import { unitApp } from '../../support/http.js';

const [PLAY, OWN] = ['14', 'FA'].map((byte) => Array(32).fill(byte).join(':')) as [string, string];
const APPS = {
  ANDROID_APPS: `com.acme.shop/${PLAY},com.acme.shop/${OWN},com.acme.rider/${PLAY}`,
  APPLE_APPS: 'ABCDE12345.com.acme.shop,ABCDE12345.com.acme.rider',
};
const STORES = 'https://play.google.com/store/apps/details?id=com.acme.shop&hl=en,https://apps.apple.com/app/id12345';
/** A project with only a mobile app: links in emails lead to the API itself. */
const NO_WEBSITE = {
  ...APPS,
  APP_TITLE: 'Kape & <Co>',
  WEB_URL: 'http://localhost:4000/',
  STORE_LINKS: STORES,
  SUPPORT_EMAIL: 'help@acme.test',
  AUDIT_RETENTION_DAYS: '400',
  BACKUP_KEEP_DAYS: '21',
};
const get = (path: string, env: Record<string, string> = {}) => request(unitApp({ config: testConfig(env) })).get(path);
const textOf = (html: string) =>
  html
    .replace(/<style>.*?<\/style>/s, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

describe('the files that let links open the app', () => {
  it('names each Android app with its certificates', async () => {
    const answer = await get('/.well-known/assetlinks.json', APPS).expect(200);
    expect(answer.type).toBe('application/json');
    const entry = (name: string, fingerprints: string[]) => ({
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: name, sha256_cert_fingerprints: fingerprints },
    });
    expect(answer.body).toEqual([entry('com.acme.shop', [PLAY, OWN]), entry('com.acme.rider', [PLAY])]);
  });

  it('gives Apple the three links of our emails, and no others', async () => {
    const answer = await get('/.well-known/apple-app-site-association', APPS).expect(200);
    expect(answer.type).toBe('application/json');
    expect(answer.body).toEqual({
      applinks: {
        details: [
          {
            appIDs: ['ABCDE12345.com.acme.shop', 'ABCDE12345.com.acme.rider'],
            components: [{ '/': '/sign-up' }, { '/': '/invitation' }, { '/': '/reset-password' }],
          },
        ],
      },
    });
  });

  it('are not there without their setting', async () => {
    for (const file of ['assetlinks.json', 'apple-app-site-association']) {
      await get(`/.well-known/${file}`).expect(404);
    }
  });
});

describe('the pages for people without a website to go to', () => {
  const pages = ['/sign-up', '/invitation', '/reset-password', '/payments/0197a0d2-5f50-7a55-9a4f-1c8e6d3b2a10'];

  it.each(pages)('%s says to use the app', async (path) => {
    const answer = await get(path, NO_WEBSITE).expect(200);
    expect(answer.type).toBe('text/html');
    expect(answer.text).toContain('Kape &amp; &lt;Co&gt;');
    expect(answer.text).not.toContain('<Co>');
  });

  it.each(pages)('%s is not there when the project has a website', async (path) => {
    await get(path, { ...NO_WEBSITE, WEB_URL: 'https://app.acme.test' }).expect(404);
  });

  it('show where to get the app', async () => {
    const { text } = await get('/invitation', NO_WEBSITE).expect(200);
    expect(text).toContain('href="https://play.google.com/store/apps/details?id=com.acme.shop&amp;hl=en"');
    expect(textOf(text)).toMatch(/Google Play.*App Store/);
    expect(textOf((await get('/invitation', { ...NO_WEBSITE, STORE_LINKS: '' })).text)).not.toContain('Google Play');
  });

  it('never ask for anything and can not run code, because their address has a secret in it [ISO 8.26]', async () => {
    for (const path of [...pages, '/delete-account']) {
      const { text, headers } = await get(path, NO_WEBSITE).expect(200);
      expect(text).not.toMatch(/<(script|form|input|img|link|iframe)|javascript:|\son\w+=/i);
      expect(headers['content-security-policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      );
      expect(headers['referrer-policy']).toBe('no-referrer');
    }
  });
});

describe('the page about deleting an account, which Google asks for [ISO 5.34]', () => {
  it('says how, with and without the app, and what is kept for how long', async () => {
    const text = textOf((await get('/delete-account', NO_WEBSITE).expect(200)).text);
    for (const part of ['Kape &amp; &lt;Co&gt;', 'help@acme.test', '400 days', '21 days']) expect(text).toContain(part);
  });

  it('is also there for projects with a website, as soon as there is an address to write to', async () => {
    await get('/delete-account', { ...NO_WEBSITE, WEB_URL: 'https://app.acme.test' }).expect(200);
    await get('/delete-account', { ...NO_WEBSITE, SUPPORT_EMAIL: '' }).expect(404);
  });

  it('leaves nothing out that really stays', async () => {
    const text = textOf((await get('/delete-account', NO_WEBSITE).expect(200)).text);
    const kept = [
      'Payments',
      'history of who did what',
      'logs of our servers',
      'internet addresses',
      'could not be sent',
    ];
    for (const part of kept) expect(text).toContain(part);
    // Nothing deletes payments, so it can't promise an end.
    expect(text).not.toContain('as long as');
  });

  it('does not talk about backups and payments that a project does not have', async () => {
    const all = textOf((await get('/delete-account', NO_WEBSITE).expect(200)).text);
    const { text } = await get('/delete-account', { ...NO_WEBSITE, BACKUP_KEEP_DAYS: '0', PAYMENT_PROVIDERS: '' });
    for (const part of [/backup/i, /payment/i]) {
      expect(all).toMatch(part);
      expect(textOf(text)).not.toMatch(part);
    }
  });
});
