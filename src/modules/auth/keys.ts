import { createPrivateKey, createPublicKey, generateKeyPair, type KeyObject, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ConfigError } from '../../platform/config/config.js';

const MINUTE = 60_000;
/** Every process reads the folder at least this often, so a new key is known before it is used. */
const RELOAD_MS = MINUTE;
const START_USING_AFTER_MS = 5 * MINUTE;
/** Access tokens live 10 minutes, so an hour after being replaced a key is no longer needed. */
const REMOVE_AFTER_MS = 60 * MINUTE;
const FILE = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)-[0-9a-f]{8}\.pem$/;

interface Key {
  id: string;
  createdAt: number;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

/**
 * The RSA keys that sign access tokens, one file per key. A new key is first only published, and
 * signs after 5 minutes. So keys can be replaced while everything runs, and nobody is signed out.
 */
export class KeyStore {
  private keys: Key[] = [];
  private readAt = 0;

  constructor(private readonly directory: string) {
    this.read();
    if (this.keys.length > 0) return;
    const fix = 'Make one with "npm run keys:rotate", or on a server with "node dist/cli/keys-rotate.js"';
    throw new ConfigError([`JWT_KEYS_DIR: no signing key in ${directory}. ${fix}`]);
  }

  /** The newest key that every process has had time to load. */
  signingKey(now = Date.now()): { id: string; key: KeyObject } {
    this.readIfOlderThan(RELOAD_MS, now);
    const known = this.keys.filter((key) => now - key.createdAt >= START_USING_AFTER_MS);
    const key = known.at(-1) ?? this.keys[0];
    if (!key) throw new Error(`No signing key in ${this.directory}`);
    return { id: key.id, key: key.privateKey };
  }

  publicKey(id: string, now = Date.now()): KeyObject | undefined {
    this.readIfOlderThan(RELOAD_MS, now);
    return this.keys.find((key) => key.id === id)?.publicKey;
  }

  /** For other services that want to check our tokens themselves. */
  jwks(): { keys: object[] } {
    this.readIfOlderThan(RELOAD_MS, Date.now());
    return {
      keys: this.keys.map(({ id, publicKey }) => ({
        ...publicKey.export({ format: 'jwk' }),
        kid: id,
        use: 'sig',
        alg: 'RS256',
      })),
    };
  }

  private readIfOlderThan(age: number, now: number): void {
    // Either way, because the clock of a server can also be set back.
    if (Math.abs(now - this.readAt) > age) this.read(now);
  }

  private read(now = Date.now()): void {
    this.readAt = now;
    this.keys = listKeys(this.directory).map(({ id, createdAt }) => {
      const privateKey = createPrivateKey(readFileSync(join(this.directory, `${id}.pem`)));
      return { id, createdAt, privateKey, publicKey: createPublicKey(privateKey) };
    });
  }
}

/** Oldest first. The time is part of the file name, so copying a file doesn't change it. */
export function listKeys(directory: string): { id: string; createdAt: number }[] {
  if (!existsSync(directory)) return [];
  const names = readdirSync(directory).sort();
  return names.flatMap((name) => {
    const match = FILE.exec(name);
    if (!match) return [];
    const [year = 0, month = 1, day, hour, minute, second] = match.slice(1).map(Number);
    return [{ id: name.slice(0, -4), createdAt: Date.UTC(year, month - 1, day, hour, minute, second) }];
  });
}

/** Adds a key, and removes those that were replaced long enough ago, or all old ones with `removeAll`. */
export async function rotateKeys(
  directory: string,
  { now = Date.now(), bits = 3072, removeAll = false } = {},
): Promise<{ added: string; removed: string[] }> {
  const { privateKey } = await promisify(generateKeyPair)('rsa', { modulusLength: bits });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date(now).toISOString().replace(/[-:]|\.\d+Z$/g, '');
  const added = `${stamp}-${randomBytes(4).toString('hex')}`;
  writeFileSync(join(directory, `${added}.pem`), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const keys = listKeys(directory);
  const removed = keys.filter(({ id }, index) => {
    if (removeAll) return id !== added;
    const next = keys[index + 1];
    return next !== undefined && now - next.createdAt > START_USING_AFTER_MS + REMOVE_AFTER_MS;
  });
  for (const { id } of removed) rmSync(join(directory, `${id}.pem`));
  return { added, removed: removed.map((key) => key.id) };
}
