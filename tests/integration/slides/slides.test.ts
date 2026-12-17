import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoredFile } from '../../../src/modules/files/file.entity.js';
import { SlideDeck } from '../../../src/modules/slides/slide-deck.entity.js';
import { slidesChanged } from '../../../src/modules/slides/slides.service.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { OutboxMessage } from '../../../src/platform/jobs/outbox-message.entity.js';
import { newFileName } from '../../../src/platform/storage/storage.js';
import { createTestApi, type Person, type TestApi } from '../../support/api.js';
import { type FakeDocRender, startFakeDocRender } from '../../support/fake-doc-render.js';
import { until } from '../../support/jobs.js';

let doc: FakeDocRender;
let api: TestApi;
let who: Person;
beforeAll(async () => {
  doc = await startFakeDocRender();
  api = await createTestApi(doc.env);
  who = await api.person();
});
beforeEach(async () => {
  Object.assign(doc, { next: 'ready', expiresIn: 21_600, pause: undefined });
  doc.calls.length = 0;
  await api.resetLimits();
  await api.app.admin.query('DELETE FROM outbox_messages; DELETE FROM slide_decks');
});
afterEach(() => void vi.restoreAllMocks());
afterAll(async () => {
  await api.stop();
  await doc.stop();
});

const calls = () => doc.calls.map(({ call }) => call);
const decks = () => api.container.db.getRepository(SlideDeck);
const deckOf = (fileId: string) => decks().findOneByOrFail({ fileId });
const prepare = (fileId: string) =>
  inTransaction(api.container.db, (tx) => api.container.slides.prepare(tx, fileId, who.id));

/** A document that was just sent, as a record of some module would have it. */
async function addFile(): Promise<string> {
  const name = newFileName('pdf');
  const fingerprint = createHash('sha256').update(name).digest('hex');
  const file = { name, originalName: 'a.pdf', size: 1, width: null, height: null, fingerprint };
  const { id } = await inTransaction(api.container.db, (tx) => tx.save(Object.assign(new StoredFile(), file)));
  await prepare(id);
  return id;
}

/** Does the planned look, whenever it is due, and returns how many seconds later the next one comes. */
async function look(): Promise<number | null> {
  const planned = await api.container.db.getRepository(OutboxMessage).find();
  await api.app.admin.query('DELETE FROM outbox_messages');
  const add = vi.spyOn(api.container.outbox, 'add').mockClear();
  for (const { payload } of planned) {
    await api.container.slides.convert(JSON.parse(payload) as { id: string; once: boolean });
  }
  const [next, ...others] = add.mock.calls.map(([, , , options]) => (options?.delayMs ?? 0) / 1000);
  expect(others).toEqual([]);
  return next ?? null;
}

describe('a document becomes slides', () => {
  it('at once, when Doc Render is quick', async () => {
    const tell = vi.spyOn(api.container.realtime, 'send');
    const id = await addFile();
    expect(await api.container.slides.of(id)).toMatchObject({ status: 'waiting', slides: [] });
    expect(await look()).toBeNull();
    const slides = await api.container.slides.of(id);
    expect(slides).toMatchObject({ status: 'ready', problem: null });
    expect(slides.slides.map(({ index }) => index)).toEqual([1, 2]);
    expect(slides.pdfUrl).toMatch(/^https:\/\/slides\.test\/files\/[0-9a-f]{64}\/deck\.pdf/);
    expect((slides.expiresAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(5.9 * 3_600_000);
    expect(calls()).toEqual(['POST /v1/convert']);
    expect(tell.mock.calls.map(([, ...rest]) => rest)).toEqual([[[who.id], slidesChanged, { fileId: id }]]);
  });

  it('with a call that follows its rules', async () => {
    const id = await addFile();
    await look();
    const [{ headers, body } = { headers: {}, body: {} }] = doc.calls;
    expect(headers).toMatchObject({ 'x-api-key': 'drk_for-tests', 'content-type': 'application/json' });
    expect(headers['user-agent']).not.toMatch(/bot|crawler|spider|scraper/i);
    // It never gets an address of this PC to call back, because it would refuse the whole request.
    expect(Object.keys(body)).toEqual(['file']);
    const { name } = await api.container.db.getRepository(StoredFile).findOneByOrFail({ id });
    const { pathname, search } = new URL(body.file ?? '');
    expect(pathname).toBe(`/files/${name}`);
    // The signature is good. Only the file itself is missing in this test.
    await request(api.http)
      .get(pathname + search)
      .expect(404);
  });

  it('later, when it takes longer. Then we look again with growing pauses', async () => {
    doc.next = 'processing';
    const tell = vi.spyOn(api.container.realtime, 'send');
    const id = await addFile();
    expect([await look(), await look(), await look()]).toEqual([3, 6, 9]);
    expect(calls()).toEqual(['POST /v1/convert', 'GET /v1/conversions/ID', 'GET /v1/conversions/ID']);
    expect((await api.container.slides.of(id)).status).toBe('waiting');
    expect(tell).not.toHaveBeenCalled();
    doc.set((await deckOf(id)).conversionId ?? '', { status: 'ready' });
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('ready');
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it('for at most 3 files at the same time, so emails are not held up', async () => {
    const ids = [await addFile(), await addFile(), await addFile(), await addFile(), await addFile()];
    const all = await decks().find();
    await api.app.admin.query('DELETE FROM outbox_messages');
    const add = vi.spyOn(api.container.outbox, 'add');
    let goOn = () => {};
    doc.pause = new Promise((resolve) => (goOn = resolve));
    const working = all.map(({ id }) => api.container.slides.convert({ id, once: false }));
    await until(() => add.mock.calls.length === 2 && doc.calls.length === 3, 'three wait for an answer');
    goOn();
    await Promise.all(working);
    expect(calls()).toHaveLength(3);
    const waiting = await decks().findBy({ status: 'waiting' });
    expect(waiting).toHaveLength(ids.length - 3);
    // They are not counted as tries, and come back soon.
    expect(waiting.map(({ attempts }) => attempts)).toEqual([0, 0]);
    expect(add.mock.calls.map(([, , , options]) => options?.delayMs)).toEqual([5000, 5000]);
    const planned = await api.container.db.getRepository(OutboxMessage).find();
    expect(planned.map(({ payload }) => (JSON.parse(payload) as { id: string }).id).sort()).toEqual(
      waiting.map(({ id }) => id).sort(),
    );
  });
});

describe('when something is wrong', () => {
  it('with the file, it says what, and does not try in a loop', async () => {
    doc.answerOnce(400, 'ENCRYPTED_PDF');
    const id = await addFile();
    expect(await look()).toBeNull();
    expect(await api.container.slides.of(id)).toMatchObject({
      status: 'failed',
      slides: [],
      problem: { code: 'ENCRYPTED_PDF', message: expect.stringContaining('password') as string },
    });
    await api.container.slides.of(id);
    expect(calls()).toEqual(['POST /v1/convert']);
    // Sending the same file again is how a person tries again.
    await prepare(id);
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('ready');
  });

  it('with the file, and that shows only later', async () => {
    doc.next = 'processing';
    const id = await addFile();
    await look();
    doc.set((await deckOf(id)).conversionId ?? '', { status: 'failed', code: 'SOMETHING_NEW' });
    expect(await look()).toBeNull();
    expect(await api.container.slides.of(id)).toMatchObject({
      status: 'failed',
      problem: { code: 'CONVERSION_FAILED' },
    });
  });

  it('because it stays busy with one file, it gives up after about 100 minutes', async () => {
    doc.next = 'processing';
    const id = await addFile();
    await look();
    await decks().update({ fileId: id }, { attempts: 199 });
    expect(await look()).toBe(30);
    expect(await look()).toBeNull();
    expect(await api.container.slides.of(id)).toMatchObject({
      status: 'failed',
      problem: { code: 'CONVERSION_TIMEOUT' },
    });
  });

  it('because it could not download the file, it starts again with a new link', async () => {
    doc.next = 'processing';
    const id = await addFile();
    for (const pause of [10, 30]) {
      await look();
      doc.set((await deckOf(id)).conversionId ?? '', { status: 'failed', code: 'DOWNLOAD_FAILED' });
      expect(await look()).toBe(pause);
      expect((await deckOf(id)).conversionId).toBeNull();
    }
    doc.next = 'ready';
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('ready');
  });

  it('because we ask too often, it waits as long as Doc Render says', async () => {
    const mails = api.emails.length;
    const id = await addFile();
    for (const seconds of [42, 7, 3, 60]) {
      doc.answerOnce(429, 'RATE_LIMITED', { 'Retry-After': `${seconds}` });
      expect(await look()).toBe(seconds);
    }
    // That is normal after a large import, so nobody gets an email.
    expect(api.emails.length).toBe(mails);
    expect(await deckOf(id)).toMatchObject({ errors: 0, attempts: 0 });
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('ready');
  });

  it('with Doc Render or our key, it keeps trying and tells the operators once', async () => {
    const mails = api.emails.length;
    const id = await addFile();
    doc.answerOnce(503, 'INSUFFICIENT_STORAGE');
    doc.answerOnce(502, 'from a proxy');
    expect([await look(), await look()]).toEqual([10, 30]);
    expect(api.emails.length).toBe(mails);
    doc.answerOnce(403, 'FORBIDDEN');
    doc.answerOnce(403, 'FORBIDDEN');
    expect([await look(), await look()]).toEqual([90, 270]);
    expect(api.emails.slice(mails).map(({ text }) => text)).toEqual([expect.stringContaining('FORBIDDEN')]);
    expect((await deckOf(id)).errors).toBe(4);
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('ready');
  });

  it('never gives addresses to an app that are not web addresses [ISO 8.28]', async () => {
    const id = await addFile();
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (...args) => {
      const text = await (await real(...args)).text();
      return new Response(text.replace('https://slides.test', 'javascript:alert(1)//'));
    });
    expect(await look()).toBe(10);
    expect((await api.container.slides.of(id)).status).toBe('waiting');
  });
});

describe('opening slides', () => {
  async function ready(): Promise<{ id: string; conversionId: string }> {
    const id = await addFile();
    await look();
    doc.calls.length = 0;
    return { id, conversionId: (await deckOf(id)).conversionId ?? '' };
  }

  it('asks Doc Render once for many visitors, and never gives links that are about to end', async () => {
    const { id, conversionId } = await ready();
    const { redis, slides } = api.container;
    const first = await slides.of(id);
    expect(calls()).toEqual([]);
    const seconds = await redis.ttl(`slides:${conversionId}`);
    expect(seconds).toBeGreaterThan(17_900);
    expect(seconds).toBeLessThanOrEqual(18_000);
    await redis.del(`slides:${conversionId}`);
    const answers = await Promise.all(Array.from({ length: 20 }, () => slides.of(id)));
    expect(calls()).toEqual(['GET /v1/conversions/ID']);
    expect(new Set(answers.map(({ pdfUrl }) => pdfUrl)).size).toBe(1);
    expect(answers[0]?.pdfUrl).not.toBe(first.pdfUrl);
    expect(answers[0]?.expiresAt).toBeInstanceOf(Date);
  });

  it('converts again when nobody looked for a day, once for all visitors', async () => {
    const { id, conversionId } = await ready();
    await api.container.redis.del(`slides:${conversionId}`);
    doc.set(conversionId);
    const answers = await Promise.all(Array.from({ length: 20 }, () => api.container.slides.of(id)));
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set(['waiting']));
    expect(await api.container.db.getRepository(OutboxMessage).count()).toBe(1);
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('ready');
    expect(calls().filter((call) => call.startsWith('POST'))).toHaveLength(1);
  });

  it('says "try again" when Doc Render is down', async () => {
    const { id, conversionId } = await ready();
    await api.container.redis.del(`slides:${conversionId}`);
    doc.answerOnce(503, 'INSUFFICIENT_STORAGE');
    await expect(api.container.slides.of(id)).rejects.toMatchObject({ status: 503 });
    expect((await api.container.slides.of(id)).status).toBe('ready');
  });

  it('starts by itself for files from before slides were switched on', async () => {
    const id = await addFile();
    await api.app.admin.query('DELETE FROM outbox_messages; DELETE FROM slide_decks');
    const answers = await Promise.all(Array.from({ length: 5 }, () => api.container.slides.of(id)));
    expect(answers.map(({ status }) => status)).toEqual(Array(5).fill('waiting'));
    expect(await decks().count()).toBe(1);
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('ready');
  });
});

describe('a webhook from Doc Render', () => {
  const post = (body: string, signature = doc.sign(body), http = api.http) =>
    request(http)
      .post('/webhooks/doc-render')
      .set({ 'Content-Type': 'application/json', 'X-Signature': signature })
      .send(body);

  it('makes us look at once, but what counts is what Doc Render then says', async () => {
    doc.next = 'processing';
    const id = await addFile();
    await look();
    await api.app.admin.query('DELETE FROM outbox_messages');
    const conversionId = (await deckOf(id)).conversionId ?? '';
    const body = JSON.stringify({ id: conversionId, status: 'ready' });
    await post(body).expect(200);
    expect(await look()).toBeNull();
    expect((await api.container.slides.of(id)).status).toBe('waiting');
    doc.set(conversionId, { status: 'ready' });
    await post(body).expect(200);
    await look();
    expect((await api.container.slides.of(id)).status).toBe('ready');
    // An old one that is sent again finds nothing to do.
    await post(body).expect(200);
    expect(await look()).toBeNull();
  });

  it('is refused without the right signature [ISO 8.26]', async () => {
    const body = JSON.stringify({ id: 'a'.repeat(64), status: 'ready' });
    for (const signature of ['', 'sha256=', `sha256=${'0'.repeat(64)}`, doc.sign(`${body} `), 'x']) {
      await post(body, signature).expect(400);
      await api.resetLimits();
    }
    await post('', doc.sign('')).expect(400);
    await post(body).expect(200);
  });
});

describe('slides of files that are gone', () => {
  it('are forgotten', async () => {
    const ids = [await addFile(), await addFile()];
    await api.app.admin.query('DELETE FROM files WHERE id = ?', [ids[0]]);
    expect(await look()).toBeNull();
    expect(calls()).toEqual(['POST /v1/convert']);
    expect(await decks().count()).toBe(1);
    expect(await api.container.slides.removeOld()).toBe(0);
    await api.app.admin.query('DELETE FROM files WHERE id = ?', [ids[1]]);
    expect(await api.container.slides.removeOld()).toBe(1);
  });
});

describe('without Doc Render', () => {
  it('everything else works, and slides are simply off', async () => {
    const plain = await createTestApi();
    try {
      const { slides, db } = plain.container;
      const id = '0197a3f0-0000-7000-8000-000000000001';
      await inTransaction(db, (tx) => slides.prepare(tx, id, null));
      expect(await db.getRepository(SlideDeck).count()).toBe(0);
      expect((await slides.of(id)).status).toBe('off');
      // Work that was still planned is forgotten. The first visitor starts it again when slides are on again.
      const deck = Object.assign(new SlideDeck(), { fileId: id, status: 'waiting' });
      await inTransaction(db, (tx) => tx.save(deck));
      await slides.convert({ id: deck.id, once: false });
      expect(await db.getRepository(SlideDeck).count()).toBe(0);
      await request(plain.http).post('/webhooks/doc-render').send('{}').expect(404);
    } finally {
      await plain.stop();
    }
  });
});
