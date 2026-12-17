import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import request, { type Test } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../../../src/platform/errors.js';
import {
  DOCUMENT,
  type FileKeeper,
  IMAGE,
  type StoredUpload,
  UploadReader,
} from '../../../src/platform/http/upload.js';
import { defineTestRoute, fakeUser, unitApp } from '../../support/http.js';
import { until } from '../../support/jobs.js';

let folder: string;
const kept: { field: string; originalName: string; text: string }[] = [];
let discarded: string[] = [];
let received: unknown;

const keeper: FileKeeper = {
  async keep(field, { path, originalName }) {
    const text = await readFile(path, 'utf8');
    kept.push({ field, originalName, text });
    if (text === 'bad') throw new AppError(400, 'VALIDATION_FAILED', 'Bad file');
    return { name: text, originalName, size: text.length, width: null, height: null, fingerprint: '' };
  },
  discardUnused: (uploads) => Promise.resolve(void discarded.push(...uploads.map((upload) => upload.name))),
};

const route = { access: 'signed-in', tag: 'Test', response: z.unknown(), method: 'post' } as const;
const routes = [
  defineTestRoute({
    ...route,
    path: '/products',
    summary: 'Optional files',
    body: z.strictObject({ name: z.string().max(10) }),
    uploads: { image: { ...IMAGE, maxMegabytes: 1 }, manual: { ...DOCUMENT, maxMegabytes: 2 } },
    handler({ body, uploads }) {
      received = { body, uploads };
      if (body.name === 'crash') throw new Error('crash');
      return { data: null };
    },
  }),
  defineTestRoute({
    ...route,
    path: '/slides',
    summary: 'A required file and no other fields',
    uploads: { file: { ...DOCUMENT, required: true } },
    handler({ uploads }) {
      // The type says that a required file is always there.
      const upload: StoredUpload = uploads.file;
      received = upload.name;
      return { data: null };
    },
  }),
  defineTestRoute({
    ...route,
    path: '/plain',
    summary: 'No files',
    body: z.strictObject({}),
    handler: () => ({ data: null }),
  }),
];

const app = (user: ReturnType<typeof fakeUser> | null = fakeUser(), freeBytes = 100 * 2 ** 30) =>
  unitApp({
    user,
    uploads: new UploadReader(keeper, folder, pino({ level: 'silent' }), () => Promise.resolve(freeBytes)),
    versions: [{ name: 'v1', routes }],
  });
const post = (path = '/products') => request(app()).post(`/api/v1${path}`);
const withData = (test: Test, data: unknown) => test.field('data', JSON.stringify(data));

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'upload-test-'));
});
beforeEach(() => {
  kept.length = 0;
  discarded = [];
  received = undefined;
});
afterAll(() => rm(folder, { recursive: true, force: true }));
const isEmpty = async () => (await readdir(folder)).length === 0;

describe('requests with files', () => {
  it('hold the fields as JSON and each file in a part of its own', async () => {
    await withData(post(), { name: 'Kape' })
      .attach('image', Buffer.from('picture'), 'Kapé ng Niña.jpg')
      .attach('manual', Buffer.from('pages'), 'manual.pdf')
      .expect(200);
    expect(received).toMatchObject({
      body: { name: 'Kape' },
      uploads: { image: { name: 'picture' }, manual: { name: 'pages' } },
    });
    expect(kept.map((file) => file.originalName)).toEqual(['Kapé ng Niña.jpg', 'manual.pdf']);
    await until(isEmpty, 'the temporary files are removed');
    expect(discarded).toEqual(['picture', 'pages']);
  });

  it('can be plain JSON, where null removes a file and silence keeps it', async () => {
    await post().send({ name: 'Kape', image: null }).expect(200);
    expect(received).toEqual({ body: { name: 'Kape' }, uploads: { image: null } });
    await withData(post(), { name: 'Kape', manual: null }).expect(200);
    expect(received).toEqual({ body: { name: 'Kape' }, uploads: { manual: null } });
  });

  it('can have no other fields', async () => {
    await post('/slides').attach('file', Buffer.from('pages'), 'slides.pdf').expect(200);
    expect(received).toBe('pages');
    await until(() => discarded.length > 0, 'the stored file is discarded');
  });

  it('are refused while the disk is almost full, so that MySQL can go on [ISO 8.6]', async () => {
    const full = () => request(app(fakeUser(), 2 * 2 ** 30 - 1)).post('/api/v1/products');
    const res = await withData(full(), { name: 'Kape' }).attach('image', Buffer.from('picture'), 'a.jpg');
    expect([res.status, res.body]).toMatchObject([503, { code: 'SERVICE_UNAVAILABLE' }]);
    expect([kept, received]).toEqual([[], undefined]);
    // Edits without a file still work.
    await full().send({ name: 'Kape' }).expect(200);
  });

  it('clean up when the work fails', async () => {
    await withData(post(), { name: 'crash' }).attach('image', Buffer.from('picture'), 'a.jpg').expect(500);
    await until(() => discarded.length > 0, 'the stored file is discarded');
    expect(discarded).toEqual(['picture']);
    expect(await isEmpty()).toBe(true);
  });

  it('clean up the first file when the second one is bad', async () => {
    await withData(post(), { name: 'Kape' })
      .attach('image', Buffer.from('picture'), 'a.jpg')
      .attach('manual', Buffer.from('bad'), 'b.pdf')
      .expect(400);
    await until(() => discarded.length > 0, 'the stored file is discarded');
    expect(discarded).toEqual(['picture']);
    expect(received).toBeUndefined();
  });
});

describe('refused uploads', () => {
  afterAll(async () => expect(await isEmpty()).toBe(true));

  it.each<[string, string, (test: Test) => Test, number, object]>([
    [
      'text instead of a file',
      '/products',
      (test) => test.send({ name: 'Kape', image: 'https://evil.test/a.jpg' }),
      400,
      { errors: [{ field: 'image', message: 'Send a file, or null to remove it' }] },
    ],
    [
      'a new file and null together',
      '/products',
      (test) => withData(test, { name: 'Kape', image: null }).attach('image', Buffer.from('x'), 'a.jpg'),
      400,
      { errors: [{ field: 'image', message: 'Send a file, or null to remove it' }] },
    ],
    [
      'no file where one is required',
      '/slides',
      (test) => test.send({}),
      400,
      { errors: [{ field: 'file', message: 'This field is required' }] },
    ],
    [
      'null where a file is required',
      '/slides',
      (test) => test.send({ file: null }),
      400,
      { errors: [{ field: 'file', message: 'This field is required' }] },
    ],
    [
      'a file in an unknown field',
      '/products',
      (test) => withData(test, { name: 'Kape' }).attach('avatar', Buffer.from('x'), 'a.jpg'),
      400,
      { errors: [{ field: 'avatar', message: 'This field is not allowed' }] },
    ],
    [
      'two files for one field',
      '/products',
      (test) =>
        withData(test, { name: 'Kape' })
          .attach('image', Buffer.from('1'), 'a.jpg')
          .attach('image', Buffer.from('2'), 'b.jpg'),
      400,
      { errors: [{ field: 'image', message: 'This field is not allowed' }] },
    ],
    [
      'a file that is too large',
      '/products',
      (test) => withData(test, { name: 'Kape' }).attach('manual', Buffer.alloc(2 * 1024 * 1024 + 1), 'a.pdf'),
      413,
      { code: 'FILE_TOO_LARGE', errors: [{ field: 'manual', message: 'The file can be at most 2 MB' }] },
    ],
    [
      'a file that is only too large for its own field',
      '/products',
      (test) => withData(test, { name: 'Kape' }).attach('image', Buffer.alloc(1024 * 1024 + 1), 'a.jpg'),
      413,
      { code: 'FILE_TOO_LARGE', errors: [{ field: 'image', message: 'The file can be at most 1 MB' }] },
    ],
    ['loose text fields', '/products', (test) => test.field('name', 'Kape'), 400, { code: 'INVALID_FORM' }],
    [
      'loose text fields next to the JSON',
      '/products',
      (test) => withData(test, { name: 'Kape' }).field('admin', 'true'),
      400,
      { code: 'INVALID_FORM' },
    ],
    ['broken JSON', '/products', (test) => test.field('data', '{name:'), 400, { code: 'INVALID_JSON' }],
    ['JSON that is no object', '/products', (test) => test.field('data', '5'), 400, { code: 'VALIDATION_FAILED' }],
    [
      'too much JSON',
      '/products',
      (test) => withData(test, { name: 'x'.repeat(110 * 1024) }),
      413,
      { code: 'BODY_TOO_LARGE' },
    ],
    [
      'fields that are not valid',
      '/products',
      (test) => withData(test, { name: 'a name that is too long' }).attach('image', Buffer.from('x'), 'a.jpg'),
      400,
      { code: 'VALIDATION_FAILED' },
    ],
    [
      'a form without its parts',
      '/products',
      (test) => test.set('Content-Type', 'multipart/form-data').send('nothing'),
      400,
      { code: 'INVALID_FORM' },
    ],
    [
      'a form that stops in the middle',
      '/products',
      (test) =>
        test
          .set('Content-Type', 'multipart/form-data; boundary=x')
          .send('--x\r\nContent-Disposition: form-data; name="image"; filename="a.jpg"\r\n\r\nhalf'),
      400,
      { code: 'INVALID_FORM' },
    ],
    [
      'another kind of form',
      '/products',
      (test) => test.type('form').send('name=Kape'),
      415,
      { code: 'UNSUPPORTED_MEDIA_TYPE' },
    ],
    [
      'a form where no file is accepted',
      '/plain',
      (test) => test.attach('image', Buffer.from('x'), 'a.jpg'),
      415,
      { code: 'UNSUPPORTED_MEDIA_TYPE' },
    ],
  ])('%s [ISO 8.28]', async (_what, path, fill, status, answer) => {
    const res = await fill(post(path));
    expect(res.body).toMatchObject({ success: false, ...answer });
    expect(res.status).toBe(status);
    expect(kept).toEqual([]);
    expect(received).toBeUndefined();
    await until(isEmpty, 'the temporary files are removed');
  });

  it('are not even read without a login [ISO 8.3]', async () => {
    const res = await request(app(null)).post('/api/v1/products').attach('image', Buffer.alloc(5000), 'a.jpg');
    expect(res.status).toBe(401);
    expect(await isEmpty()).toBe(true);
  });

  it('leave nothing behind when the sender disappears in the middle', async () => {
    const server = createServer(app());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
    socket.write(
      'POST /api/v1/products HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=x\r\nContent-Length: 900000\r\n\r\n' +
        '--x\r\nContent-Disposition: form-data; name="image"; filename="a.jpg"\r\n\r\n' +
        'x'.repeat(100_000),
    );
    const files = async () => (await readdir(folder, { recursive: true })).length;
    await until(async () => (await files()) >= 2, 'the file is being written');
    socket.destroy();
    await until(isEmpty, 'the temporary files are removed');
    await new Promise((resolve) => server.close(resolve));
  });
});
