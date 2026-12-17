import type { ValueTransformer } from 'typeorm';
import { decrypt, encrypt, type Keyring } from '../crypto.js';

/** Settings for UUID columns. Plain ASCII keeps indexes small and comparisons exact. */
export const UUID = { type: 'char', length: 36, charset: 'ascii', collation: 'ascii_bin' } as const;

/** Settings for email addresses. Exact comparison, so `josé@…` never matches the account of `jose@…`. */
export const EMAIL = { type: 'varchar', length: 254, charset: 'ascii', collation: 'ascii_bin' } as const;

/** Settings for IDs that another system makes. Exact comparison, because there `evt_a` and `evt_A` differ. */
export const EXTERNAL_ID = { type: 'varchar', length: 255, charset: 'ascii', collation: 'ascii_bin' } as const;

/** Settings for a SHA-256 value in hex. */
export const HASH = { type: 'char', length: 64, charset: 'ascii', collation: 'ascii_bin' } as const;

/** Settings for moments in time: UTC, to the millisecond. */
export const DATE_TIME = { type: 'datetime', precision: 3 } as const;
export const NOW = 'CURRENT_TIMESTAMP(3)';

/** Whole numbers in `bigint` columns, such as money. Fails instead of silently rounding a huge value. */
export const wholeNumber: ValueTransformer = {
  to: (value: number | null | undefined) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error(`${value} is not a whole number`);
    return value;
  },
  from: (value: string | number | null) => {
    if (value === null) return null;
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new Error('A stored number is too large to read exactly');
    return number;
  },
};

let keyring: Keyring | undefined;
const encryptedNames = new WeakMap<object, string>();

/** Called once at startup with the keys from the settings. */
export function useEncryptionKeys(keys: Keyring): void {
  keyring = keys;
}

/** Stores a column encrypted with AES-256-GCM. `name` is `table.column`, and must not change later. */
export function encrypted(name: string): ValueTransformer {
  const keys = (): Keyring => {
    if (!keyring) throw new Error('Encryption keys are not loaded');
    return keyring;
  };
  const transformer = {
    to: (value: string | null | undefined) => (typeof value === 'string' ? encrypt(value, keys(), name) : value),
    from: (value: string | null) => (value === null ? null : decrypt(value, keys(), name)),
  };
  encryptedNames.set(transformer, name);
  return transformer;
}

/** The name given to `encrypted`, or undefined for a column that is not encrypted. */
export const encryptedName = (transformer: unknown): string | undefined =>
  typeof transformer === 'object' && transformer !== null ? encryptedNames.get(transformer) : undefined;
