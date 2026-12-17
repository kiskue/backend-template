import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { fillExample, toAppName } from '../../../src/platform/cli/env-file.js';
import { loadConfig, SETTING_NAMES } from '../../../src/platform/config/config.js';

const example = readFileSync('.env.example', 'utf8');
const free = () => Promise.resolve(true);
/** Optional settings that are explained in a comment instead of being set. */
const EXPLAINED = [
  ...['DB_TLS_CA_FILE', 'APP_TITLE', 'SMTP_USER', 'SMTP_PASSWORD', 'WEB_URL', 'CLAMAV_URL'],
  ...['DOC_RENDER_API_KEY', 'DOC_RENDER_WEBHOOK_SECRET'],
  ...['S3_BUCKET', 'S3_REGION', 'S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'],
  ...['EXPO_ACCESS_TOKEN', 'ANDROID_APPS', 'APPLE_APPS', 'STORE_LINKS', 'SUPPORT_EMAIL'],
];

describe('.env.example', () => {
  it('becomes a .env that the app accepts', async () => {
    const env = parseEnv(await fillExample(example, 'my-shop', free)) as Record<string, string>;
    expect(loadConfig(env).app.name).toBe('my-shop');
    expect(Object.values(env).join()).not.toMatch(/[<>]/);
    expect(env.REDIS_URL).toContain(env.REDIS_PASSWORD);
  });

  it('gives every project its own secrets', async () => {
    expect(await fillExample(example, 'a', free)).not.toBe(await fillExample(example, 'a', free));
  });

  it('moves to the next free ports, also inside addresses', async () => {
    const env = parseEnv(
      await fillExample(example, 'a', (port) => Promise.resolve(![4000, 6380, 6381].includes(port))),
    );
    expect(env).toMatchObject({
      PORT: '4001',
      PUBLIC_URL: 'http://localhost:4001',
      REDIS_PORT: '6382',
      DB_PORT: '3307',
    });
    expect(env.REDIS_URL).toMatch(/@127\.0\.0\.1:6382$/);
  });

  it('explains every setting', () => {
    for (const name of SETTING_NAMES) {
      const pattern = EXPLAINED.includes(name) ? new RegExp(`^#.*${name}`, 'm') : new RegExp(`^${name}=`, 'm');
      expect(example, name).toMatch(pattern);
    }
  });

  it('makes a valid app name from any folder name', () => {
    expect(['My Shop API', '2026_demo-', '***'].map(toAppName)).toEqual(['my-shop-api', 'demo', 'backend']);
  });
});
