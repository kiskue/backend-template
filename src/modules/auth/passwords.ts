import { argon2, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { safeEqual } from '../../platform/crypto.js';

const derive = promisify(argon2);

/** OWASP's recommended minimum for argon2id: 19 MiB of memory and two passes. */
const CURRENT = { memory: 19_456, passes: 2, parallelism: 1 };
const TAG_LENGTH = 32;

interface Parts {
  memory: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  tag: Buffer;
}

/** The same password typed on another keyboard can have other bytes for the same letter. */
const toBytes = (plain: string) => Buffer.from(plain.normalize('NFKC'), 'utf8');
const base64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');

/** Returns the standard text form `$argon2id$v=19$m=…,t=…,p=…$salt$hash`, which other tools can read too. */
export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const { memory, passes, parallelism } = CURRENT;
  const tag = await derive('argon2id', { message: toBytes(plain), nonce: salt, tagLength: TAG_LENGTH, ...CURRENT });
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${base64(salt)}$${base64(tag)}`;
}

export async function verifyPassword(plain: string, stored: string): Promise<{ ok: boolean; needsRehash: boolean }> {
  const { salt, tag, ...cost } = parse(stored);
  const actual = await derive('argon2id', { message: toBytes(plain), nonce: salt, tagLength: tag.length, ...cost });
  const ok = safeEqual(actual, tag);
  const outdated = cost.memory !== CURRENT.memory || cost.passes !== CURRENT.passes;
  return { ok, needsRehash: ok && outdated };
}

function parse(stored: string): Parts {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([\w+/]+)\$([\w+/]+)$/.exec(stored);
  if (!match) throw new Error('A stored password hash has an unknown format');
  const [, memory, passes, parallelism, salt = '', tag = ''] = match;
  return {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    salt: Buffer.from(salt, 'base64'),
    tag: Buffer.from(tag, 'base64'),
  };
}

let nobody: Promise<string> | undefined;
/** Takes as long as a real check, so the answer time doesn't show whether an account exists. */
export async function pretendToVerify(plain: string): Promise<{ ok: false; needsRehash: false }> {
  nobody ??= hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(plain, await nobody);
  return { ok: false, needsRehash: false };
}
