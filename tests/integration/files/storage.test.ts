import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createStorage } from '../../../src/platform/storage/create-storage.js';
import { DiskStorage } from '../../../src/platform/storage/disk-storage.js';
import { newFileName, type Storage } from '../../../src/platform/storage/storage.js';
import { testConfig } from '../../support/config.js';
import { pdf } from '../../support/files.js';

const BUCKET = `files-${randomBytes(5).toString('hex')}`;
let folder: string;
const storages = {} as Record<'disk' | 's3', Storage>;

const s3Settings = () => {
  const { endpoint, accessKeyId, secretAccessKey } = inject('servers').s3;
  return {
    STORAGE_DRIVER: 's3',
    STORAGE_DIR: folder,
    S3_BUCKET: BUCKET,
    S3_REGION: 'us-east-1',
    S3_ENDPOINT: endpoint,
    S3_ACCESS_KEY_ID: accessKeyId,
    S3_SECRET_ACCESS_KEY: secretAccessKey,
  };
};

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storage-'));
  const { endpoint, ...credentials } = inject('servers').s3;
  const client = new S3Client({ region: 'us-east-1', endpoint, forcePathStyle: true, credentials });
  await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
  client.destroy();
  storages.disk = await createStorage(testConfig({ STORAGE_DIR: folder }));
  storages.s3 = await createStorage(testConfig(s3Settings()));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

/** Saves a new file the way an upload does, and returns its name. */
async function store(storage: Storage, contents = pdf()): Promise<string> {
  const name = newFileName('pdf');
  const path = join(folder, 'tmp', name);
  await writeFile(path, contents);
  await storage.save(name, path);
  return name;
}

async function names(storage: Storage): Promise<string[]> {
  const found: string[] = [];
  for await (const { name } of storage.list()) found.push(name);
  return found;
}

describe.each(['disk', 's3'] as const)('storage on %s', (kind) => {
  it('keeps exactly what was saved, and empties the temporary folder', async () => {
    const contents = randomBytes(300_000);
    const name = await store(storages[kind], contents);
    expect((await buffer(await storages[kind].open(name))).equals(contents)).toBe(true);
    expect(await readdir(join(folder, 'tmp'))).toEqual([]);
  });

  it('lists every file with the time it was saved', async () => {
    const name = await store(storages[kind]);
    for await (const file of storages[kind].list()) {
      if (file.name === name) expect(Math.abs(Date.now() - file.savedAt.getTime())).toBeLessThan(60_000);
    }
    expect(await names(storages[kind])).toContain(name);
  });

  it('removes a file, also when it is already gone', async () => {
    const name = await store(storages[kind]);
    await storages[kind].remove(name);
    await storages[kind].remove(name);
    expect(await names(storages[kind])).not.toContain(name);
    await expect(storages[kind].open(name)).rejects.toMatchObject({ status: 404 });
  });

  it.each(['../../.env', '/etc/passwd', 'C:\\Windows\\win.ini', 'photo.jpg'])(
    'never touches %s [ISO 8.28]',
    async (name) => {
      const path = join(folder, 'tmp', 'outside');
      await writeFile(path, 'x');
      for (const work of [
        () => storages[kind].open(name),
        () => storages[kind].remove(name),
        () => storages[kind].save(name, path),
      ]) {
        await expect(work()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
      await rm(path);
    },
  );
});

describe('links straight to S3 [ISO 5.15]', () => {
  it('open the file, with its type and its download name', async () => {
    const name = await store(storages.s3, pdf('Resibo'));
    const answer = await fetch(await storages.s3.link(name, { downloadAs: 'Resibo ni Niña.pdf' }));
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain('Resibo');
    expect(answer.headers.get('content-type')).toBe('application/pdf');
    expect(answer.headers.get('cache-control')).toBe('private, max-age=900, immutable');
    const disposition = answer.headers.get('content-disposition') ?? '';
    expect(disposition).toContain('attachment');
    expect(disposition).toContain("filename*=UTF-8''Resibo%20ni%20Ni%C3%B1a.pdf");
  });

  it('are the only way in: without or with a changed signature the file stays closed', async () => {
    const link = new URL(await storages.s3.link(await store(storages.s3)));
    expect((await fetch(link.origin + link.pathname)).status).toBe(403);
    link.searchParams.set('X-Amz-Expires', '604800');
    expect((await fetch(link)).status).toBe(403);
  });

  it('stay the same for 5 minutes, so browsers can use the copy they already have', async () => {
    const name = await store(storages.s3);
    const signed = async () => new URL(await storages.s3.link(name)).searchParams.get('X-Amz-Date') ?? '';
    expect(await signed()).toMatch(/T\d\d\d[05]00Z$/);
  });
});

describe('choosing the storage', () => {
  it('uses the disk unless the settings say otherwise', () => {
    expect(storages.disk).toBeInstanceOf(DiskStorage);
    expect(storages.s3).not.toBeInstanceOf(DiskStorage);
  });

  it('keeps projects and environments apart in one bucket', async () => {
    const other = await createStorage(testConfig({ ...s3Settings(), APP_NAME: 'another-shop' }));
    const name = await store(storages.s3);
    expect(await names(other)).toEqual([]);
    await expect(other.open(name)).rejects.toMatchObject({ status: 404 });
  });

  it('fails at startup when the folder can not be used', async () => {
    await writeFile(join(folder, 'a-file'), '');
    await expect(createStorage(testConfig({ STORAGE_DIR: join(folder, 'a-file') }))).rejects.toThrow();
  });

  it('reports an unreachable service instead of hanging', async () => {
    const path = join(folder, 'unsent');
    await writeFile(path, pdf());
    const away = await createStorage(testConfig({ ...s3Settings(), S3_ENDPOINT: 'http://127.0.0.1:9' }));
    await expect(away.save(newFileName('pdf'), path)).rejects.toThrow();
  });
});
