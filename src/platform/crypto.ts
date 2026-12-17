import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** Keys for encrypted columns. The first one encrypts; all of them can decrypt. */
export interface Keyring {
  activeId: string;
  keys: ReadonlyMap<string, Buffer>;
}

/** One master secret, a separate key per use, so a leak of one doesn't expose the others. */
export function deriveKey(secret: string | Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, '', purpose, 32));
}

export const sha256Hex = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

export const hmac = (key: string | Buffer, value: string | Buffer): Buffer =>
  createHmac('sha256', key).update(value).digest();

export const hmacHex = (key: string | Buffer, value: string | Buffer): string => hmac(key, value).toString('hex');

/** Compares without leaking where the values differ. Different lengths are simply not equal. */
export function safeEqual(a: string | Buffer, b: string | Buffer): boolean {
  const left = Buffer.isBuffer(a) ? a : Buffer.from(a, 'utf8');
  const right = Buffer.isBuffer(b) ? b : Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

/**
 * Encrypts text with AES-256-GCM. `context` (for example `users.mfaSecret`) is bound to the result,
 * so a value copied into another column won't decrypt.
 */
export function encrypt(text: string, keyring: Keyring, context: string): string {
  const key = keyring.keys.get(keyring.activeId);
  if (!key) throw new Error(`Encryption key "${keyring.activeId}" is missing`);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context, 'utf8'));
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return ['v1', keyring.activeId, ...[iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url'))].join(
    '.',
  );
}

export function decrypt(value: string, keyring: Keyring, context: string): string {
  const [version, keyId, iv, tag, data, ...rest] = value.split('.');
  if (version !== 'v1' || !keyId || !iv || !tag || data === undefined || rest.length > 0) {
    throw new Error('Encrypted value has an unknown format');
  }
  const key = keyring.keys.get(keyId);
  if (!key) throw new Error(`Encryption key "${keyId}" is missing`);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: 16 })
    .setAAD(Buffer.from(context, 'utf8'))
    .setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}
