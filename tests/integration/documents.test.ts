import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Document } from '../../src/modules/documents/document.entity.js';
import { StoredFile } from '../../src/modules/files/file.entity.js';
import { type Call, createTestApi, PASSWORD, type TestApi } from '../support/api.js';
import { type FakeDocRender, startFakeDocRender } from '../support/fake-doc-render.js';
import { pdf, photo } from '../support/files.js';

interface Shown {
  id: string;
  title: string;
  file: { id: string; name: string; url: string };
}

let doc: FakeDocRender;
let api: TestApi;
let as: Call;
beforeAll(async () => {
  doc = await startFakeDocRender();
  api = await createTestApi(doc.env);
  as = await api.phone(await api.person());
});
beforeEach(() => api.resetLimits());
afterAll(async () => {
  await api.stop();
  await doc.stop();
});

const dataOf = <T = Shown>(res: { body: unknown }) => (res.body as { data: T }).data;
const send = (method: 'post' | 'patch', path: string, fields: object, file?: Buffer, by = as) => {
  const form = by(method, path).field('data', JSON.stringify(fields));
  return file ? form.attach('file', file, 'Ulat ni Niña.pdf') : form;
};
const add = async (text = randomUUID()) =>
  dataOf(await send('post', '/documents', { title: 'Report' }, pdf(text)).expect(201));
const slidesOf = async (id: string) =>
  dataOf<{ status: string; slides: object[] }>(await as('get', `/documents/${id}/slides`).expect(200));

describe('documents', () => {
  it('are kept as they were sent, and become slides', async () => {
    const document = await add();
    expect(document).toMatchObject({ title: 'Report', file: { name: 'Ulat ni Niña.pdf' } });
    expect((await slidesOf(document.id)).status).toBe('waiting');
    await api.runJobs();
    const slides = await slidesOf(document.id);
    expect(slides.status).toBe('ready');
    expect(slides.slides).toHaveLength(2);
  });

  it('get new slides with a new file, and keep them with a new title', async () => {
    const { id, file } = await add();
    await api.runJobs();
    const renamed = dataOf(await as('patch', `/documents/${id}`, { title: 'Final' }).expect(200));
    expect(renamed).toMatchObject({ title: 'Final', file: { id: file.id } });
    expect((await slidesOf(id)).status).toBe('ready');
    const changed = dataOf(await send('patch', `/documents/${id}`, {}, pdf('2')).expect(200));
    expect(changed.file.id).not.toBe(file.id);
    expect((await slidesOf(id)).status).toBe('waiting');
    await api.runJobs();
    expect((await slidesOf(id)).status).toBe('ready');
    expect(await api.container.db.getRepository(StoredFile).existsBy({ id: file.id })).toBe(false);
  });

  it('always have a file, of a kind that can be shown', async () => {
    await as('post', '/documents', { title: 'Empty' }).expect(400);
    await send('post', '/documents', { title: 'Photo' }, await photo()).expect(400);
    const { id } = await add();
    const res = await as('patch', `/documents/${id}`, { file: null }).expect(400);
    expect(res.body).toMatchObject({ errors: [{ field: 'file' }] });
  });

  it('belong to one person [ISO 8.3]', async () => {
    const { id } = await add();
    const stranger = await api.phone(await api.person());
    await stranger('get', `/documents/${id}`).expect(404);
    await stranger('get', `/documents/${id}/slides`).expect(404);
    await stranger('patch', `/documents/${id}`, { title: 'Mine' }).expect(404);
    await stranger('delete', `/documents/${id}`).expect(404);
    expect(dataOf<Shown[]>(await stranger('get', '/documents').expect(200))).toEqual([]);
    expect(dataOf<Shown[]>(await as('get', '/documents?limit=1').expect(200))[0]?.id).toBe(id);
  });

  it('disappear with their file', async () => {
    const { id, file } = await add();
    await as('delete', `/documents/${id}`).expect(200);
    await as('get', `/documents/${id}`).expect(404);
    await api.runJobs();
    expect(await api.container.db.getRepository(StoredFile).existsBy({ id: file.id })).toBe(false);
  });

  it('that were still being saved while the account was erased are removed at night [ISO 8.10]', async () => {
    const ana = await api.person();
    await (await api.phone(ana))('post', '/me/erase', { password: PASSWORD }).expect(200);
    const { id, file } = await add();
    await api.app.admin.query('UPDATE documents SET userId = ? WHERE id = ?', [ana.id, id]);
    expect(await api.container.users.eraseLeftovers()).toBeGreaterThan(0);
    await api.runJobs();
    const { db } = api.container;
    expect(await db.getRepository(Document).existsBy({ id })).toBe(false);
    expect(await db.getRepository(StoredFile).existsBy({ id: file.id })).toBe(false);
  });

  it('are part of the copy of personal data, and disappear with the account [ISO 5.34]', async () => {
    const phone = await api.phone(await api.person());
    const { file } = dataOf(await send('post', '/documents', { title: 'CV' }, pdf('cv'), phone).expect(201));
    const copy = await phone('post', '/me/data', { password: PASSWORD }).expect(200);
    expect(copy.body).toMatchObject({ documents: [{ title: 'CV', file: { name: 'Ulat ni Niña.pdf' } }] });
    await phone('post', '/me/erase', { password: PASSWORD }).expect(200);
    await api.runJobs();
    expect(await api.container.db.getRepository(StoredFile).existsBy({ id: file.id })).toBe(false);
  });
});
