import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defineNotification } from '../../../src/modules/notifications/define.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { type Call, createTestApi, PASSWORD, type Person, type TestApi } from '../../support/api.js';
import { until } from '../../support/jobs.js';
import { heardBy, type RunningApi, startApi } from '../../support/sockets.js';

interface Entry {
  id: string;
  category: string;
  title: string;
  text: string;
  target: { screen: string; id: string | null };
  readAt: string | null;
  createdAt: string;
}

const paid = defineNotification<{ id: string; amount: string }>({
  category: 'orders',
  screen: 'order',
  en: { title: 'Payment received', push: 'Your order is paid.', inbox: ({ amount }) => `We received ${amount}.` },
  fil: { title: 'Natanggap ang bayad', push: 'Bayad na ito.', inbox: ({ amount }) => `Natanggap ang ${amount}.` },
});
const news = defineNotification({
  category: 'general',
  screen: 'inbox',
  en: { title: 'News', push: 'There is news.', inbox: 'We are open on Sunday.' },
  fil: { title: 'Balita', push: 'May balita.', inbox: 'Bukas kami sa Linggo.' },
});

let api: TestApi;
let server: RunningApi;
let who: Person;
let as: Call & { tokens: { accessToken: string } };
beforeAll(async () => {
  api = await createTestApi();
  server = await startApi(api.container);
});
beforeEach(async () => {
  await api.resetLimits();
  who = await api.person();
  as = await api.phone(who);
});
afterAll(async () => {
  await server.stop();
  await api.stop();
});

const send = (to: string | string[]) =>
  inTransaction(api.container.db, (tx) => api.container.notifications.tell(tx, to, news, {}));
const read = async (path = '', call: Call = as) =>
  (await call('get', `/me/notifications${path}`).expect(200)).body as { data: Entry[]; meta: { nextCursor: string } };
const unread = async () =>
  ((await as('get', '/me/notifications/unread-count').expect(200)).body as { data: { count: number } }).data.count;

describe('the inbox', () => {
  it('takes no message about a record without a UUID, because the app could not load it', async () => {
    const { db, notifications } = api.container;
    const message = { id: 'INV-2026-001', amount: '₱1.00' };
    await expect(inTransaction(db, (tx) => notifications.tell(tx, who.id, paid, message))).rejects.toThrow('UUID');
    expect((await read()).data).toEqual([]);
  });

  it('has the full text in both languages, once the change is saved', async () => {
    const id = randomUUID();
    const { db, notifications } = api.container;
    const tellAnd = (then: () => void) =>
      inTransaction(db, async (tx) => {
        await notifications.tell(tx, who.id, paid, { id, amount: '₱199.50' });
        then();
      });
    const failed = tellAnd(() => {
      throw new Error('not saved after all');
    });
    await expect(failed).rejects.toThrow('not saved after all');
    expect((await read()).data).toEqual([]);

    await tellAnd(() => undefined);
    const { data } = await read();
    expect(data).toEqual([
      {
        id: expect.any(String) as string,
        category: 'orders',
        title: 'Payment received',
        text: 'We received ₱199.50.',
        target: { screen: 'order', id },
        readAt: null,
        createdAt: expect.any(String) as string,
      },
    ]);
    const [inFilipino] = (await read('?language=fil')).data;
    expect(inFilipino).toMatchObject({ title: 'Natanggap ang bayad', text: 'Natanggap ang ₱199.50.' });
    await as('get', '/me/notifications?language=de').expect(400);
  });

  it('shows English when an older entry has no text in a language that was added later', async () => {
    await send(who.id);
    await api.app.admin.query("UPDATE notifications SET texts = JSON_REMOVE(texts, '$.fil') WHERE userId = ?", [
      who.id,
    ]);
    expect((await read('?language=fil')).data[0]?.title).toBe('News');
  });

  it('comes in pages, newest first', async () => {
    for (let i = 0; i < 3; i += 1) await send(who.id);
    const all = (await read()).data.map(({ id }) => id);
    expect(all).toEqual([...all].sort().reverse());
    const first = await read('?limit=2');
    expect(first.data.map(({ id }) => id)).toEqual(all.slice(0, 2));
    const second = await read(`?limit=2&cursor=${first.meta.nextCursor}`);
    expect(second.data.map(({ id }) => id)).toEqual(all.slice(2));
    expect(second.meta.nextCursor).toBeNull();
  });

  it('counts what is unread, and remembers when something was read first', async () => {
    for (let i = 0; i < 2; i += 1) await send(who.id);
    expect(await unread()).toBe(2);
    const [entry] = (await read()).data;
    await as('post', `/me/notifications/${entry?.id}/read`).expect(200);
    const readAt = (await read()).data[0]?.readAt;
    expect(readAt).toEqual(expect.any(String));
    await as('post', `/me/notifications/${entry?.id}/read`).expect(200);
    expect((await read()).data.map((one) => one.readAt)).toEqual([readAt, null]);
    expect(await unread()).toBe(1);
  });

  it('marks everything as read, except what arrived after the app loaded the list', async () => {
    for (let i = 0; i < 2; i += 1) await send(who.id);
    const [newest] = (await read()).data;
    await send(who.id);
    await as('post', '/me/notifications/read-all', { upTo: newest?.id }).expect(200);
    expect((await read()).data.map(({ readAt }) => readAt === null)).toEqual([true, false, false]);
    await as('post', '/me/notifications/read-all').expect(200);
    expect(await unread()).toBe(0);
  });

  it('belongs to one person. Nobody else can see or change it [ISO 8.3]', async () => {
    const other = await api.person();
    const theirs = await api.phone(other);
    await send([who.id, other.id, other.id]);
    const [mine] = (await read()).data;
    const all = (await read('', theirs)).data;
    expect(all).toHaveLength(1);
    expect(all[0]?.id).not.toBe(mine?.id);
    await theirs('post', `/me/notifications/${mine?.id}/read`).expect(404);
    await theirs('post', '/me/notifications/read-all', { upTo: mine?.id }).expect(200);
    await theirs('post', '/me/notifications/read-all').expect(200);
    expect(await unread()).toBe(1);
    await api.call('get', '/me/notifications').expect(401);
  });

  it('tells open apps that it changed, with an ID and nothing else', async () => {
    const heard = heardBy(await server.connect({ token: as.tokens.accessToken }));
    await send(who.id);
    await send(who.id);
    await until(() => heard.length === 2, 'both entries are announced');
    const [newer, older] = (await read()).data.map(({ id }) => id);
    expect(heard).toEqual([older, newer].map((id) => ['inbox.changed', { id }]));
    // Other devices of this person show the number too.
    await as('post', `/me/notifications/${older}/read`).expect(200);
    await as('post', '/me/notifications/read-all').expect(200);
    await until(() => heard.length === 4, 'reading is announced');
    expect(heard.slice(2)).toEqual([older, newer].map((id) => ['inbox.changed', { id }]));
    // Nothing changed, so there is nothing to tell.
    await as('post', '/me/notifications/read-all').expect(200);
    await as('post', `/me/notifications/${older}/read`).expect(200);
    await send(who.id);
    await until(() => heard.length > 4, 'the next entry is announced');
    expect(heard).toHaveLength(5);
  });

  it('forgets entries after 90 days [ISO 8.10]', async () => {
    for (let i = 0; i < 2; i += 1) await send(who.id);
    const [newer, older] = (await read()).data;
    const setAge = (id: string | undefined, days: number) =>
      api.app.admin.query('UPDATE notifications SET createdAt = NOW(3) - INTERVAL ? DAY WHERE id = ?', [days, id]);
    await setAge(older?.id, 91);
    await setAge(newer?.id, 89);
    expect(await api.container.inbox.removeOld()).toBe(1);
    expect((await read()).data.map(({ id }) => id)).toEqual([newer?.id]);
  });
});

describe('the inbox and personal data [ISO 5.34]', () => {
  it('is part of the copy that people can download', async () => {
    await send(who.id);
    const copy = await as('post', '/me/data', { password: PASSWORD }).expect(200);
    expect(copy.body).toMatchObject({
      notifications: { inbox: [{ category: 'general', title: 'News', text: 'We are open on Sunday.', readAt: null }] },
    });
  });

  it('is gone with the account, and nothing new is saved for someone who left', async () => {
    const rows = async () => {
      const [found] = await api.app.admin.query('SELECT id FROM notifications WHERE userId = ?', [who.id]);
      return (found as unknown[]).length;
    };
    await send(who.id);
    expect(await rows()).toBe(1);
    await as('post', '/me/erase', { password: PASSWORD }).expect(200);
    expect(await rows()).toBe(0);
    // For example a refund that arrives a day later.
    await send(who.id);
    await send([who.id, (await api.person()).id]);
    expect(await rows()).toBe(0);
  });
});
