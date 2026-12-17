import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { Keyring } from '../../crypto.js';

/** A problem with a backup that a person can solve. */
export class BackupError extends Error {
  override readonly name = 'BackupError';
}

const FORMAT = 'BACKUP1';
const PIECE = 1024 * 1024;
const TAG = 16;

/**
 * Encrypts a stream of any length with AES-256-GCM, in pieces, so it never has to fit in memory. The first line
 * names the key. Each file gets a key of its own, so counting the pieces is enough to never use a nonce twice.
 */
export async function* encryptPieces(source: AsyncIterable<Buffer>, keyring: Keyring): AsyncGenerator<Buffer> {
  const salt = randomBytes(32);
  const start = Buffer.from(`${FORMAT} ${keyring.activeId} ${salt.toString('base64url')}\n`, 'latin1');
  const key = fileKey(keyring, keyring.activeId, salt);
  yield start;
  let number = 0;
  for await (const [piece, last] of cut(source, PIECE)) {
    const cipher = createCipheriv('aes-256-gcm', key, nonce(number, last)).setAAD(start);
    yield Buffer.concat([cipher.update(piece), cipher.final(), cipher.getAuthTag()]);
    number += 1;
  }
}

/** Fails when the file was changed, or when its end is missing. */
export async function* decryptFile(path: string, keyring: Keyring): AsyncGenerator<Buffer> {
  const start = await firstLine(path);
  const [format, keyId = '', salt = ''] = start.toString('latin1').trimEnd().split(' ');
  if (format !== FORMAT) throw new BackupError(`${path} is not a backup`);
  const key = fileKey(keyring, keyId, Buffer.from(salt, 'base64url'));
  let number = 0;
  for await (const [piece, last] of cut(createReadStream(path, { start: start.length }), PIECE + TAG)) {
    const data = piece.subarray(0, -TAG);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce(number, last), { authTagLength: TAG }).setAAD(start);
    let text: Buffer;
    try {
      text = Buffer.concat([decipher.setAuthTag(piece.subarray(-TAG)).update(data), decipher.final()]);
    } catch {
      throw new BackupError(`${path} is damaged or incomplete`);
    }
    yield text;
    number += 1;
  }
}

function fileKey({ keys }: Keyring, id: string, salt: Buffer): Buffer {
  const key = keys.get(id);
  if (!key) throw new BackupError(`This backup needs the encryption key "${id}". Add it to DATA_ENCRYPTION_KEYS`);
  return Buffer.from(hkdfSync('sha256', key, salt, 'backup', 32));
}

/** The number of the piece, and whether it is the last one. So pieces can't be left out or change places. */
function nonce(number: number, last: boolean): Buffer {
  const value = Buffer.alloc(12);
  value.writeUInt8(last ? 1 : 0, 0);
  value.writeUInt32BE(number, 8);
  return value;
}

async function* cut(source: AsyncIterable<Buffer>, size: number): AsyncGenerator<[piece: Buffer, last: boolean]> {
  let waiting: Buffer[] = [];
  let length = 0;
  for await (const data of source) {
    waiting.push(data);
    length += data.length;
    if (length <= size) continue;
    let all = Buffer.concat(waiting);
    // What fits exactly stays, because it may be the last one.
    for (; all.length > size; all = all.subarray(size)) yield [all.subarray(0, size), false];
    waiting = [all];
    length = all.length;
  }
  yield [Buffer.concat(waiting), true];
}

async function firstLine(path: string): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(300), 0, 300, 0);
    return buffer.subarray(0, buffer.subarray(0, bytesRead).indexOf(10) + 1);
  } finally {
    await file.close();
  }
}
