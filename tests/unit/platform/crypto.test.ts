import { describe, expect, it } from 'vitest';
import { decrypt, deriveKey, encrypt, type Keyring, safeEqual } from '../../../src/platform/crypto.js';

const ring = (activeId: string, ...ids: string[]): Keyring => ({
  activeId,
  keys: new Map(ids.map((id) => [id, Buffer.alloc(32, id)])),
});

describe('crypto [ISO 8.24]', () => {
  it('decrypts what it encrypted, including accents and emoji', () => {
    const text = 'Peña 👍🏽';
    expect(decrypt(encrypt(text, ring('a', 'a'), 'users.x'), ring('a', 'a'), 'users.x')).toBe(text);
  });

  it('gives a different result each time', () => {
    expect(encrypt('x', ring('a', 'a'), 'c')).not.toBe(encrypt('x', ring('a', 'a'), 'c'));
  });

  it('fails when the value was changed or moved to another column', () => {
    const value = encrypt('secret', ring('a', 'a'), 'users.x');
    const changed = value.slice(0, -2) + (value.endsWith('AA') ? 'BB' : 'AA');
    expect(() => decrypt(changed, ring('a', 'a'), 'users.x')).toThrow();
    expect(() => decrypt(value, ring('a', 'a'), 'users.y')).toThrow();
  });

  it('refuses a shortened authentication tag', () => {
    const parts = encrypt('secret', ring('a', 'a'), 'c').split('.');
    parts[3] = Buffer.from(parts[3] ?? '', 'base64url')
      .subarray(0, 4)
      .toString('base64url');
    expect(() => decrypt(parts.join('.'), ring('a', 'a'), 'c')).toThrow();
  });

  it('still reads old values after the key is rotated', () => {
    const old = encrypt('secret', ring('a', 'a'), 'c');
    expect(decrypt(old, ring('b', 'b', 'a'), 'c')).toBe('secret');
    expect(() => decrypt(old, ring('b', 'b'), 'c')).toThrow(/"a" is missing/);
  });

  it('derives a different key per purpose', () => {
    expect(deriveKey('s', 'csrf').equals(deriveKey('s', 'links'))).toBe(false);
  });

  it('compares values of different lengths without throwing', () => {
    expect([safeEqual('abc', 'abc'), safeEqual('abc', 'abcd'), safeEqual('é', 'e')]).toEqual([true, false, false]);
  });
});
