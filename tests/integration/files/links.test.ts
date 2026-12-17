import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineRoute } from '../../../src/api/define-route.js';
import { V1 } from '../../../src/api/v1/index.js';
import type { Container } from '../../../src/app/container.js';
import { StoredFile } from '../../../src/modules/files/file.entity.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { DOCUMENT, IMAGE, type StoredUpload } from '../../../src/platform/http/upload.js';
import { SignedLinks } from '../../../src/platform/storage/signed-links.js';
import { newFileName } from '../../../src/platform/storage/storage.js';
import { type Call, createTestApi, type Person, type TestApi } from '../../support/api.js';
import { pdf, photo } from '../../support/files.js';

/** These keep a file without a record, to look at files alone. Real routes use `files.set`. */
const keep = ({ db }: Container, upload: StoredUpload) =>
  inTransaction(db, (tx) => tx.save(Object.assign(new StoredFile(), upload)));
const route = { method: 'post', tag: 'Test', access: 'signed-in', response: z.unknown() } as const;
const routes = [
  ...V1.routes,
  defineRoute({
    ...route,
    path: '/kept-images',
    summary: 'Keep an image',
    uploads: { file: { ...IMAGE, required: true } },
    handler: async ({ uploads }, app) => ({ data: await app.files.image(await keep(app, uploads.file)) }),
  }),
  defineRoute({
    ...route,
    path: '/kept-documents',
    summary: 'Keep a document',
    uploads: { file: { ...DOCUMENT, required: true } },
    handler: async ({ uploads }, app) => ({ data: await app.files.document(await keep(app, uploads.file)) }),
  }),
];

let api: TestApi;
let who: Person;
let as: Call;
beforeAll(async () => {
  api = await createTestApi({}, { versions: [{ name: 'v1', routes }] });
  who = await api.person();
  as = await api.phone(who);
});
beforeEach(() => api.resetLimits());
afterAll(() => api.stop());

async function sendFile(path: string, contents: Buffer, name: string) {
  const res = await as('post', path).attach('file', contents, name).expect(200);
  return (res.body as { data: { url: string; name: string; size: number } }).data;
}
/** Opens a link without any login, as a browser does for `<img src>`. */
const open = (url: string, method: 'get' | 'head' = 'get') => {
  const { pathname, search } = new URL(url);
  return request(api.http)[method](pathname + search);
};

describe('links to images', () => {
  it('open without a login and can be kept by the browser until they expire', async () => {
    const { url } = await sendFile('/kept-images', await photo({ width: 300, height: 100 }), 'a.jpg');
    expect(url).toMatch(/^http:\/\/localhost:4000\/files\/[0-9a-f]{32}\.webp\?expires=\d+&signature=[\w-]{43}$/);
    const res = await open(url).buffer(true).expect(200);
    expect(await sharp(res.body as Buffer).metadata()).toMatchObject({ format: 'webp', width: 300, height: 100 });
    expect(res.headers).toMatchObject({
      'content-type': 'image/webp',
      'cross-origin-resource-policy': 'cross-origin',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox",
    });
    expect(res.headers['content-disposition']).toBeUndefined();
    const seconds = Number(/^private, max-age=(\d+), immutable$/.exec(res.headers['cache-control'] ?? '')?.[1]);
    expect(seconds).toBeGreaterThan(9 * 60);
    expect(seconds).toBeLessThanOrEqual(15 * 60);
  });

  it('can be read by our own web front ends only', async () => {
    const { url } = await sendFile('/kept-images', await photo(), 'a.jpg');
    const ours = await open(url).set('Origin', 'https://app.test').expect(200);
    expect(ours.headers['access-control-allow-origin']).toBe('https://app.test');
    const other = await open(url).set('Origin', 'https://evil.test').expect(200);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('can give a part of a file, or only its details', async () => {
    const { url } = await sendFile('/kept-documents', pdf(), 'a.pdf');
    const part = await open(url).set('Range', 'bytes=0-4').expect(206);
    expect(String(part.body)).toBe('%PDF-');
    const wrong = await open(url).set('Range', 'bytes=900-').expect(416);
    expect(wrong.body).toMatchObject({ success: false, code: 'RANGE_NOT_SATISFIABLE' });
    expect(wrong.headers['cache-control']).toBe('no-store');
    expect(wrong.headers['content-disposition']).toBeUndefined();
    const details = await open(url, 'head').expect(200);
    expect(details.headers['content-length']).toBe(String(pdf().length));
  });

  it('do not open anything else [ISO 5.15]', async () => {
    const { url } = await sendFile('/kept-images', await photo(), 'a.jpg');
    const other = await sendFile('/kept-images', await photo(), 'b.jpg');
    const swapped = new URL(url);
    swapped.pathname = new URL(other.url).pathname;
    const refused = await open(swapped.href).expect(403);
    expect(refused.body).toMatchObject({ code: 'LINK_NOT_VALID' });
    expect(refused.headers['cache-control']).toBe('no-store');
    for (const path of ['/files/..%2F..%2Fpackage.json', '/files/.env', '/files/', '/files/a/b']) {
      const res = await request(api.http).get(`${path}?expires=9999999999&signature=x`);
      expect([403, 404], path).toContain(res.status);
    }
  });

  it('stop working after 15 minutes, or when the file is deleted', async () => {
    const { config } = api.container;
    const links = new SignedLinks(config.secrets.app, `${config.app.publicUrl}/files`);
    const old = await open(links.make(newFileName('webp'), '', Date.now() - 16 * 60_000)).expect(403);
    expect(old.body).toMatchObject({ code: 'LINK_EXPIRED' });
    const gone = await open(links.make(newFileName('webp'))).expect(404);
    expect(gone.body).toMatchObject({ code: 'NOT_FOUND', message: 'File not found' });
    expect(gone.headers['cache-control']).toBe('no-store');
  });
});

describe('links to documents', () => {
  it('download the file exactly as it was sent, under its own name', async () => {
    const contents = Buffer.concat([pdf(), randomBytes(200_000)]);
    const sent = await sendFile('/kept-documents', contents, 'Resibo ni Niña.pdf');
    expect(sent).toMatchObject({ name: 'Resibo ni Niña.pdf', size: contents.length });
    const res = await open(sent.url).buffer(true).expect(200);
    expect((res.body as Buffer).equals(contents)).toBe(true);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="Resibo ni Ni?a.pdf"; filename*=UTF-8\'\'Resibo%20ni%20Ni%C3%B1a.pdf',
    );
  });

  it.each([
    ['invoice.hta', 'invoice.hta.pdf'],
    ['page.html', 'page.html.pdf'],
    ['REPORT.PDF', 'REPORT.PDF'],
    ['invoice\u202Efdp.exe', 'invoicefdp.exe.pdf'],
    ['C:\\Users\\Ana\\taxes.pdf', 'taxes.pdf'],
    ['../../etc/passwd', 'passwd.pdf'],
    ['a"b;c.pdf', 'a"b;c.pdf'],
    [`${'ñ'.repeat(300)}.pdf`, `${'ñ'.repeat(190)}.pdf`],
    ['.pdf', '.pdf'],
  ])('never end in something that runs as a program: %j [ISO 8.7]', async (name, expected) => {
    const sent = await sendFile('/kept-documents', pdf(), name);
    expect(sent.name).toBe(expected);
    const res = await open(sent.url).expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename/);
  });
});

describe('limits and problems', () => {
  it('30 uploads a minute for each person, while other edits go on [ISO 8.6]', async () => {
    const statuses: number[] = [];
    for (let count = 0; count < 31; count += 1) {
      statuses.push(
        (await as('post', '/kept-documents').attach('file', Buffer.from('not a document'), 'a.pdf')).status,
      );
    }
    expect(statuses.filter((status) => status === 400)).toHaveLength(30);
    expect(statuses.at(-1)).toBe(429);
    await as('post', '/kept-documents', {}).expect(400);
  });

  it('2 GB a day for each person, so nobody can fill the disk [ISO 8.6]', async () => {
    const files = api.container.db.getRepository(StoredFile);
    const before = await files.count();
    const { redis } = api.container;
    await redis.set(`limit:stored:${who.id}`, 1_999_000, 'PX', 60_000);
    const send = () => as('post', '/kept-documents').attach('file', pdf('x'.repeat(700_000)), 'a.pdf');
    await send().expect(200);
    const res = await send();
    expect([res.status, await files.count()]).toEqual([429, before + 1]);
    const other = await api.phone(await api.person());
    await other('post', '/kept-documents').attach('file', pdf(), 'a.pdf').expect(200);
  });

  it('answers 503 and saves no record when the storage fails', async () => {
    const { storage, db } = api.container;
    const before = await db.getRepository(StoredFile).count();
    const broken = vi
      .spyOn(storage, 'save')
      .mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    const res = await as('post', '/kept-images').attach('file', await photo(), 'a.jpg');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ message: 'The file could not be stored. Please try again' });
    expect(res.text).not.toContain('full');
    expect(await db.getRepository(StoredFile).count()).toBe(before);
    broken.mockRestore();
  });
});
