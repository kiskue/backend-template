import { describe, expect, it } from 'vitest';
import { deviceName } from '../../../src/modules/auth/device.js';

describe('device names', () => {
  it.each([
    [
      'Chrome on Windows',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0 Safari/537.36',
      '',
    ],
    ['Edge on Windows', 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/143.0 Safari/537.36 Edg/143.0', ''],
    ['Safari on iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) Version/19.1 Mobile Safari/604.1', ''],
    ['Safari on macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/19.1 Safari/605.1.15', ''],
    ['shop-app 2.1.0 on Android', 'okhttp/5.1.0 (Linux; Android 16)', 'shop-app/2.1.0'],
    ['an unknown device', 'curl/8.11', ''],
  ])('%s', (name, userAgent, client) => {
    expect(deviceName(userAgent, client)).toBe(name);
  });

  it('never repeat text that the caller made up, because the name ends up in an email', () => {
    expect(deviceName('Go to evil.example now', 'Your account is blocked/1.0')).toBe('an unknown device');
    expect(deviceName(undefined, 'shop-app/1.0\r\nBcc: x')).toBe('an unknown device');
  });
});
