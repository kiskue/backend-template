import { type AppConfig, loadConfig } from '../../src/platform/config/config.js';

export const TEST_ENV: Record<string, string> = {
  APP_ENV: 'test',
  PUBLIC_URL: 'http://localhost:4000',
  WEB_ORIGINS: 'https://app.test',
  DB_PASSWORD: 'unused',
  REDIS_URL: 'redis://localhost:1',
  APP_SECRET: 'unit-tests-only-unit-tests-only-unit-tests',
  DATA_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}`,
  LOG_LEVEL: 'error',
  PAYMENT_PROVIDERS: 'fake',
};

export const testConfig = (env: Record<string, string> = {}): AppConfig => loadConfig({ ...TEST_ENV, ...env });
