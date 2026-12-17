import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../../src/platform/config/config.js';

const key = Buffer.alloc(32, 7).toString('base64');
const local = {
  APP_ENV: 'local',
  PUBLIC_URL: 'http://localhost:4000',
  DB_PASSWORD: 'dev',
  REDIS_URL: 'redis://localhost:6380',
  APP_SECRET: 'x'.repeat(40),
  DATA_ENCRYPTION_KEYS: `k1:${key}`,
};
const server = {
  ...local,
  APP_NAME: 'acme-shop',
  APP_ENV: 'production',
  PUBLIC_URL: 'https://api.acme.test/',
  TRUST_PROXY: 'loopback',
  DB_PASSWORD: 'Vt9-long-enough-value',
  REDIS_URL: 'redis://:r3dis-value@127.0.0.1:6379',
  WEB_ORIGINS: 'https://app.acme.test',
  SMTP_HOST: 'smtp.acme.test',
  MAIL_FROM: 'Acme <no-reply@acme.test>',
  ALERT_EMAIL: 'ops@acme.test, dev@acme.test',
};

function problemsOf(env: Record<string, string>): string[] {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
}

describe('loadConfig [ISO 8.9]', () => {
  it('accepts a local setup and fills in defaults', () => {
    const config = loadConfig(local);
    expect(config.deployed).toBe(false);
    expect(config.db).toMatchObject({ name: 'app', auditName: 'app_audit', trashName: 'app_trash', port: 3307 });
    expect(config.redis.prefix).toBe('backend-template:local');
  });

  it('reports every problem at once', () => {
    const problems = problemsOf({ PORT: 'abc' });
    for (const name of [
      'APP_ENV',
      'PORT',
      'PUBLIC_URL',
      'DB_PASSWORD',
      'REDIS_URL',
      'APP_SECRET',
      'DATA_ENCRYPTION_KEYS',
    ]) {
      expect(
        problems.some((problem) => problem.startsWith(`${name}:`)),
        name,
      ).toBe(true);
    }
  });

  it('has no default for APP_ENV, so a server never starts with local rules by accident', () => {
    const { APP_ENV: _omitted, ...rest } = server;
    expect(problemsOf(rest)).toEqual([expect.stringMatching(/^APP_ENV:/)]);
  });

  it('accepts a complete production setup and removes the trailing slash', () => {
    expect(loadConfig(server).app.publicUrl).toBe('https://api.acme.test');
  });

  it('sends email only over an encrypted connection, and links to the web front end', () => {
    const config = loadConfig(server);
    expect(config.mail).toMatchObject({ requireTls: true, port: 587, alertTo: ['ops@acme.test', 'dev@acme.test'] });
    expect(config.app).toMatchObject({ webUrl: 'https://app.acme.test', title: 'Acme Shop' });
    expect(loadConfig({ ...server, SMTP_HOST: '127.0.0.1' }).mail.requireTls).toBe(false);
  });

  it.each(['dev', 'staging', 'production'])('refuses development values on %s', (APP_ENV) => {
    const problems = problemsOf({ ...local, APP_ENV, APP_SECRET: 'change-me-change-me-change-me-change-me' });
    for (const name of [
      // Two projects that both keep the name of the template would share their files and jobs.
      'APP_NAME',
      'TRUST_PROXY',
      'PUBLIC_URL',
      'APP_SECRET',
      'DB_PASSWORD',
      'REDIS_URL',
      'SMTP_HOST',
      'MAIL_FROM',
      'ALERT_EMAIL',
      'WEB_URL',
    ]) {
      expect(
        problems.some((problem) => problem.startsWith(`${name}:`)),
        name,
      ).toBe(true);
    }
  });

  it('needs encryption when MySQL or Redis is on another server [ISO 8.24]', () => {
    const problems = problemsOf({ ...server, DB_HOST: 'db.internal', REDIS_URL: 'redis://:value@cache.internal:6379' });
    expect(problems).toEqual([expect.stringMatching(/^DB_TLS:/), expect.stringMatching(/^REDIS_URL:/)]);
  });

  it('keeps files on this server, or in S3 when everything for that is set', () => {
    expect(loadConfig(local).storage).toMatchObject({ s3: undefined, clamAv: undefined });
    const s3 = { ...server, STORAGE_DRIVER: 's3', S3_BUCKET: 'acme-files' };
    expect(loadConfig({ ...s3, S3_REGION: 'ap-southeast-1' }).storage.s3).toEqual({
      bucket: 'acme-files',
      region: 'ap-southeast-1',
      endpoint: undefined,
      login: undefined,
      prefix: 'acme-shop/production/files',
    });
    expect(problemsOf({ ...s3, S3_BUCKET: '', S3_ACCESS_KEY_ID: 'id' })).toEqual([
      expect.stringMatching(/^S3_BUCKET:/),
      expect.stringMatching(/^S3_REGION:/),
      expect.stringMatching(/^S3_ACCESS_KEY_ID:/),
    ]);
    expect(loadConfig({ ...s3, S3_ENDPOINT: 'https://s3.acme.test' }).storage.s3?.region).toBe('auto');
    expect(problemsOf({ ...s3, S3_ENDPOINT: 'http://s3.acme.test' })).toEqual([expect.stringMatching(/^S3_ENDPOINT:/)]);
    expect(loadConfig({ ...local, CLAMAV_URL: 'tcp://scanner' }).storage.clamAv).toEqual({
      host: 'scanner',
      port: 3310,
    });
  });

  it('reads which payment providers are on, and refuses the fake one on production', () => {
    const providersOf = (value: string, env = local) =>
      loadConfig({ ...env, PAYMENT_PROVIDERS: value }).payments.providers;
    expect(providersOf('')).toEqual([]);
    expect(providersOf('paymongo, stripe:retired')).toEqual([
      { name: 'paymongo', retired: false },
      { name: 'stripe', retired: true },
    ]);
    for (const value of ['Stripe', 'stripe:off', 'stripe;paymongo', '1pay']) {
      expect(problemsOf({ ...local, PAYMENT_PROVIDERS: value }), value).toHaveLength(1);
    }
    expect(problemsOf({ ...server, PAYMENT_PROVIDERS: 'paymongo' })).toEqual([]);
    expect(problemsOf({ ...server, PAYMENT_PROVIDERS: 'paymongo,fake' })).toHaveLength(1);
    expect(problemsOf({ ...server, PAYMENT_PROVIDERS: 'fake:retired' })).toHaveLength(1);
    expect(problemsOf({ ...server, APP_ENV: 'staging', PAYMENT_PROVIDERS: 'fake' })).toEqual([]);
  });

  it('sends pushes only when asked to, and from a server only with an access token', () => {
    expect(loadConfig(local).push).toBeUndefined();
    expect(loadConfig({ ...local, PUSH_PROVIDER: 'expo' }).push).toEqual({ accessToken: undefined });
    const expo = { ...server, PUSH_PROVIDER: 'expo' };
    expect(problemsOf(expo)).toEqual([expect.stringMatching(/^EXPO_ACCESS_TOKEN:/)]);
    expect(loadConfig({ ...expo, EXPO_ACCESS_TOKEN: 'expo-value' }).push).toEqual({ accessToken: 'expo-value' });
    expect(problemsOf({ ...local, PUSH_PROVIDER: 'firebase' })).toEqual([expect.stringMatching(/^PUSH_PROVIDER:/)]);
  });

  it('reads which mobile apps may open the links in emails', () => {
    const [play, own] = ['0A', 'F7'].map((byte) => Array(32).fill(byte).join(':')) as [string, string];
    const ANDROID_APPS = `com.acme.shop/${play}, com.acme.shop/${own.toLowerCase()}, com.acme.rider/${play}`;
    const APPLE_APPS = 'ABCDE12345.com.acme.shop,ABCDE12345.com.acme.rider';
    const STORE_LINKS =
      'https://play.google.com/store/apps/details?id=com.acme.shop,https://apps.apple.com/app/id12345';
    const config = loadConfig({ ...server, ANDROID_APPS, APPLE_APPS, STORE_LINKS, SUPPORT_EMAIL: 'help@acme.test' });
    expect(config.mobile).toEqual({
      androidApps: [
        { packageName: 'com.acme.shop', fingerprints: [play, own] },
        { packageName: 'com.acme.rider', fingerprints: [play] },
      ],
      appleApps: ['ABCDE12345.com.acme.shop', 'ABCDE12345.com.acme.rider'],
      storeLinks: STORE_LINKS.split(','),
    });
    expect(config.app.supportEmail).toBe('help@acme.test');
    expect(loadConfig(server).mobile).toEqual({ androidApps: [], appleApps: [], storeLinks: [] });
    const wrong = {
      ANDROID_APPS: ['com.acme.shop', 'com.acme.shop/0A:0A', `shop/${play}`, `com.acme.shop/${play}:0A`],
      APPLE_APPS: ['com.acme.shop', 'ABCDE12345', 'abcde12345.com.acme.shop'],
      STORE_LINKS: ['http://play.google.com/store', 'play.google.com', 'javascript:alert(1)'],
      SUPPORT_EMAIL: ['help'],
    };
    for (const [name, values] of Object.entries(wrong)) {
      for (const value of values) {
        expect(problemsOf({ ...server, [name]: value }), value).toEqual([
          expect.stringMatching(new RegExp(`^${name}:`)),
        ]);
      }
    }
  });

  it('never repeats a secret in the error', () => {
    const secret = 'change-me-SENSITIVE-VALUE-change-me-change';
    const text = problemsOf({ ...local, APP_ENV: 'production', APP_SECRET: secret, DB_PASSWORD: 'SENSITIVE' }).join(
      '\n',
    );
    expect(text).not.toContain('SENSITIVE');
  });

  it('refuses to trust every proxy', () => {
    expect(problemsOf({ ...server, TRUST_PROXY: 'true' })).toEqual([expect.stringMatching(/^TRUST_PROXY:/)]);
  });

  it.each(['*', 'https://app.test/path', 'app.test'])('refuses %s as a web origin', (WEB_ORIGINS) => {
    expect(problemsOf({ ...local, WEB_ORIGINS })).toEqual([expect.stringMatching(/^WEB_ORIGINS:/)]);
  });

  it('refuses a website without encryption, except on a computer of a developer [ISO 8.24]', () => {
    expect(problemsOf({ ...local, WEB_ORIGINS: 'http://localhost:3000' })).toEqual([]);
    const WEB_ORIGINS = 'https://app.acme.test,http://admin.acme.test';
    expect(problemsOf({ ...server, WEB_ORIGINS })).toEqual([expect.stringMatching(/^WEB_ORIGINS:/)]);
  });

  it('reads a secret from a file, and refuses both forms together', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'config-')), 'db');
    writeFileSync(file, 'from-file\n');
    const { DB_PASSWORD: _omitted, ...rest } = local;
    expect(loadConfig({ ...rest, DB_PASSWORD_FILE: file }).db.logins.app.password).toBe('from-file');
    expect(problemsOf({ ...local, DB_PASSWORD_FILE: file })).toEqual([expect.stringMatching(/not both/)]);
  });

  it('keeps older encryption keys and uses the first one', () => {
    const older = Buffer.alloc(32, 1).toString('base64');
    const { encryption } = loadConfig({ ...local, DATA_ENCRYPTION_KEYS: `k2:${key},k1:${older}` }).secrets;
    expect([encryption.activeId, encryption.keys.size]).toEqual(['k2', 2]);
  });
});
