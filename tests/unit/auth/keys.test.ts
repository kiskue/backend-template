import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeyStore, listKeys, rotateKeys } from '../../../src/modules/auth/keys.js';

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 16, 8);
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'keys-'));
});
afterEach(() => rmSync(directory, { recursive: true }));

const rotate = (minutes: number, removeAll = false) =>
  rotateKeys(directory, { now: START + minutes * MINUTE, bits: 2048, removeAll });

describe('signing keys [ISO 8.24]', () => {
  it('can be replaced while everything runs', async () => {
    const { added: first } = await rotate(0);
    const store = new KeyStore(directory);
    const signer = (minutes: number) => store.signingKey(START + minutes * MINUTE).id;
    expect(signer(0)).toBe(first);

    const { added: second, removed } = await rotate(100);
    expect(removed).toEqual([]);
    // Every process has a few minutes to read the new key before anything is signed with it.
    expect(signer(102)).toBe(first);
    expect(store.publicKey(second, START + 102 * MINUTE)).toBeDefined();
    expect(signer(106)).toBe(second);

    expect((await rotate(130)).removed).toEqual([]);
    expect((await rotate(170)).removed).toEqual([first]);
  });

  it('are removed at once when one was stolen', async () => {
    const { added: stolen } = await rotate(0);
    const { added, removed } = await rotate(100, true);
    expect(removed).toEqual([stolen]);
    expect(listKeys(directory).map((key) => key.id)).toEqual([added]);
    expect(new KeyStore(directory).signingKey(START + 100 * MINUTE).id).toBe(added);
  });

  it('publish only their public half', async () => {
    const { added } = await rotate(0);
    const { keys } = new KeyStore(directory).jwks();
    expect(keys).toEqual([
      { kty: 'RSA', kid: added, use: 'sig', alg: 'RS256', e: 'AQAB', n: expect.any(String) as string },
    ]);
  });

  it('give a clear error when there is none, and ignore other files', () => {
    expect(() => new KeyStore(join(directory, 'missing'))).toThrow('npm run keys:rotate');
    writeFileSync(join(directory, 'notes.txt'), 'hello');
    expect(listKeys(directory)).toEqual([]);
    expect(readdirSync(directory)).toEqual(['notes.txt']);
  });
});
