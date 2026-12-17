import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { decryptFile, encryptPieces } from '../../../src/platform/db/backup/encrypted-file.js';

const MB = 1024 * 1024;
const keyring = { activeId: 'k1', keys: new Map([['k1', randomBytes(32)]]) };

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'encrypted-'));
});
afterAll(() => rm(folder, { recursive: true }));

function encrypt(data: Buffer): Promise<Buffer[]> {
  const parts = Array.from({ length: Math.ceil(data.length / 60_000) }, (_, i) =>
    data.subarray(i * 60_000, (i + 1) * 60_000),
  );
  return Readable.from(encryptPieces(Readable.from(parts), keyring)).toArray() as Promise<Buffer[]>;
}

async function decrypt(pieces: Buffer[]): Promise<Buffer> {
  const path = join(folder, 'file');
  await writeFile(path, Buffer.concat(pieces));
  return buffer(decryptFile(path, keyring));
}

it.each([0, 1, MB - 1, MB, MB + 1, 3 * MB])('gives back a file of %i bytes as it was', async (size) => {
  const data = randomBytes(size);
  const pieces = await encrypt(data);
  expect(pieces).toHaveLength(1 + Math.max(1, Math.ceil(size / MB)));
  expect((await decrypt(pieces)).equals(data)).toBe(true);
});

it('notices pieces that are missing, doubled, in another order or from another backup [ISO 8.24]', async () => {
  const data = randomBytes(3 * MB + 5);
  const [start, a, b, c, end] = (await encrypt(data)) as [Buffer, Buffer, Buffer, Buffer, Buffer];
  const other = (await encrypt(data)) as [Buffer, Buffer, Buffer, Buffer, Buffer];
  expect((await decrypt([start, a, b, c, end])).equals(data)).toBe(true);
  const cases = {
    'another order': [start, b, a, c, end],
    'one missing': [start, a, c, end],
    'one doubled': [start, a, a, b, c, end],
    'the end missing': [start, a, b, c],
    'something added': [start, a, b, c, end, Buffer.from('x')],
    'a piece of another backup': [start, a, other[2], c, end],
    'the first line of another backup': [other[0], a, b, c, end],
  };
  for (const [what, pieces] of Object.entries(cases)) {
    await expect(decrypt(pieces), what).rejects.toThrow('is damaged or incomplete');
  }
});
