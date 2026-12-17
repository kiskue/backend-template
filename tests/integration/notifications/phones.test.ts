import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Session } from '../../../src/modules/auth/session.entity.js';
import { type Call, createTestApi, PASSWORD, type Person, type TestApi } from '../../support/api.js';
import { until } from '../../support/jobs.js';

let api: TestApi;
let who: Person;
let as: Call & { tokens: { refreshToken: string } };
beforeAll(async () => {
  api = await createTestApi();
});
beforeEach(async () => {
  await api.resetLimits();
  who = await api.person();
  as = await api.phone(who);
});
afterAll(() => api.stop());

const newToken = () => `ExponentPushToken[${randomUUID().replaceAll('-', '').slice(0, 22)}]`;
const details = (changes: object = {}) => ({
  pushToken: newToken(),
  platform: 'android',
  appVersion: '1.4.0',
  language: 'fil',
  ...changes,
});

interface Row {
  deviceId: string;
  pushToken: string;
  appVersion: string;
  language: string;
}
/** The phones of these people, as they are in the database. */
async function phonesOf(...people: Person[]): Promise<Row[]> {
  const [rows] = await api.app.admin.query('SELECT * FROM push_devices WHERE userId IN (?) ORDER BY id', [
    people.map(({ id }) => id),
  ]);
  return rows as Row[];
}

describe('a phone that gets pushes', () => {
  it('is registered once, and changed when something about it is new', async () => {
    const id = randomUUID();
    const first = details();
    await as('put', `/me/devices/${id}`, first).expect(200);
    await as('put', `/me/devices/${id}`, first).expect(200);
    await as('put', `/me/devices/${id}`, { ...details(), appVersion: '1.5.0', language: 'en' }).expect(200);
    const phones = await phonesOf(who);
    expect(phones).toHaveLength(1);
    expect(phones[0]).toMatchObject({ deviceId: id, appVersion: '1.5.0', language: 'en', platform: 'android' });
    const history = await api.app.history({ entity: 'push_devices', actorId: who.id });
    expect(history.map(({ action }) => action).sort()).toEqual(['create', 'update']);
  });

  it('keeps its push token secret: in the database, the history and a copy of the data [ISO 8.24]', async () => {
    const { pushToken, ...rest } = details();
    await as('put', `/me/devices/${randomUUID()}`, { pushToken, ...rest }).expect(200);
    const [phone] = await phonesOf(who);
    expect(phone?.pushToken).toMatch(/^v1\./);
    const copy = await as('post', '/me/data', { password: PASSWORD }).expect(200);
    const history = await api.app.history({ entity: 'push_devices', actorId: who.id });
    expect(history).toHaveLength(1);
    expect(JSON.stringify([phone, history, copy.body])).not.toContain(pushToken.slice(18, -1));
    expect(copy.body).toMatchObject({ notifications: { phones: [{ ...rest }] } });
    expect(copy.text).not.toContain('Hash');
  });

  it('belongs to whoever signed in on it last', async () => {
    const phone = details();
    const id = randomUUID();
    await as('put', `/me/devices/${id}`, phone).expect(200);
    // The first person signed out without a connection, so the server still has their session.
    const next = await api.person();
    await (await api.phone(next))('put', `/me/devices/${id}`, phone).expect(200);
    expect(await phonesOf(who)).toEqual([]);
    expect(await phonesOf(next)).toHaveLength(1);
  });

  it('is the only one of its session, and keeps its place when the same person signs in again', async () => {
    await as('put', `/me/devices/${randomUUID()}`, details()).expect(200);
    // The app was reset, and made a new ID.
    const id = randomUUID();
    await as('put', `/me/devices/${id}`, details()).expect(200);
    expect((await phonesOf(who)).map(({ deviceId }) => deviceId)).toEqual([id]);
    const again = await api.phone(who);
    await again('put', `/me/devices/${id}`, details()).expect(200);
    expect(await phonesOf(who)).toHaveLength(1);
    await again('put', `/me/devices/${randomUUID()}`, details()).expect(200);
    await as('put', `/me/devices/${id}`, details()).expect(200);
    expect(await phonesOf(who)).toHaveLength(2);
  });

  it('is registered once when two requests arrive together', async () => {
    const id = randomUUID();
    const phone = details();
    const answers = await Promise.all([1, 2, 3].map(() => as('put', `/me/devices/${id}`, phone)));
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(await phonesOf(who)).toHaveLength(1);
  });

  it('can be removed by its owner and by nobody else [ISO 8.3]', async () => {
    const id = randomUUID();
    await as('put', `/me/devices/${id}`, details()).expect(200);
    const other = await api.phone(await api.person());
    await other('delete', `/me/devices/${id}`).expect(404);
    expect(await phonesOf(who)).toHaveLength(1);
    await as('delete', `/me/devices/${id}`).expect(200);
    expect(await phonesOf(who)).toEqual([]);
    await as('delete', `/me/devices/${id}`).expect(404);
  });

  it.each([
    ['a token of another service', { pushToken: 'fcm:abcdef' }],
    ['something after the token', { pushToken: 'ExponentPushToken[abc] ' }],
    ['a line break in the token', { pushToken: 'ExponentPushToken[ab\nc]' }],
    ['another platform', { platform: 'windows' }],
    ['a language without texts', { language: 'de' }],
    ['no version', { appVersion: '' }],
    ['an unknown field', { userId: randomUUID() }],
  ])('is refused with %s', async (_what, changes) => {
    await as('put', `/me/devices/${randomUUID()}`, details(changes)).expect(400);
    await as('put', '/me/devices/my-phone', details()).expect(400);
    expect(await phonesOf(who)).toEqual([]);
  });

  it('needs a session that is still open', async () => {
    await (await api.phone(who))('delete', '/me/sessions').expect(200);
    await as('put', `/me/devices/${randomUUID()}`, details()).expect(401);
    expect(await phonesOf(who)).toEqual([]);
  });

  it('is forgotten at night when its session ended [ISO 8.10]', async () => {
    const second = await api.phone(who);
    const third = await api.phone(who);
    for (const call of [as, second, third]) await call('put', `/me/devices/${randomUUID()}`, details()).expect(200);
    const [first, middle, last] = await phonesOf(who);
    await second('delete', '/me/sessions').expect(200);
    await api.container.pushSettings.removeOld();
    expect(await phonesOf(who)).toEqual([middle]);
    expect([first, last]).not.toContain(undefined);
    await api.app.admin.query('DELETE FROM sessions WHERE userId = ?', [who.id]);
    expect(await api.container.pushSettings.removeOld()).toBe(1);
    expect(await phonesOf(who)).toEqual([]);
  });

  it('is forgotten at night when its session ran out by itself (SESSION_DAYS)', async () => {
    const someoneElse = await api.person();
    await as('put', `/me/devices/${randomUUID()}`, details()).expect(200);
    await (await api.phone(someoneElse))('put', `/me/devices/${randomUUID()}`, details()).expect(200);
    await api.container.pushSettings.removeOld();
    const past = new Date(Date.now() - 60_000);
    await api.container.db.getRepository(Session).update({ userId: who.id }, { expiresAt: past });
    expect(await api.container.pushSettings.removeOld()).toBe(1);
    expect(await phonesOf(who)).toEqual([]);
    expect(await phonesOf(someoneElse)).toHaveLength(1);
  });
});

describe('forgetting phones at night', () => {
  /** Runs `work` while another connection changes something and has not saved it yet. */
  async function during(sql: string, values: unknown[], work: () => Promise<void>, save: () => Promise<unknown>) {
    const other = api.container.db.createQueryRunner();
    await other.startTransaction();
    try {
      await other.query(sql, values);
      const working = work();
      await save();
      await other.commitTransaction();
      await working;
    } finally {
      await other.release();
    }
  }
  const clean = async () => void (await api.container.pushSettings.removeOld());

  it('does not wait for people who are signed in, and they do not wait for it', async () => {
    await as('put', `/me/devices/${randomUUID()}`, details()).expect(200);
    let done = false;
    const work = () => clean().then(() => void (done = true));
    await during('SELECT id FROM sessions WHERE userId = ? FOR UPDATE', [who.id], work, () =>
      until(() => done, 'the cleaning is done', 5000),
    );
    expect(await phonesOf(who)).toHaveLength(1);
  });

  it('keeps a phone on which somebody signs in again at that moment', async () => {
    const id = randomUUID();
    await as('put', `/me/devices/${id}`, details()).expect(200);
    const next = await api.phone(who);
    await as('post', '/auth/logout', { refreshToken: as.tokens.refreshToken }).expect(200);
    const session = '(SELECT id FROM sessions WHERE userId = ? AND endedAt IS NULL)';
    const sql = `UPDATE push_devices SET sessionId = ${session} WHERE deviceId = ?`;
    // Long enough for the cleaning to see the old session and to wait for the phone.
    await during(sql, [who.id, id], clean, () => wait(500));
    expect(await phonesOf(who)).toHaveLength(1);
    await next('get', '/me').expect(200);
  });
});

describe('what people want a push for', () => {
  const choices = async () =>
    ((await as('get', '/me/notification-preferences').expect(200)).body as { data: object }).data;

  it('is everything, until they switch something off', async () => {
    expect(await choices()).toEqual({ orders: true, general: true });
    const answer = await as('put', '/me/notification-preferences', { orders: false, general: true }).expect(200);
    expect(answer.body).toMatchObject({ data: { orders: false, general: true } });
    expect(await choices()).toEqual({ orders: false, general: true });
    await as('put', '/me/notification-preferences', { orders: true }).expect(200);
    expect(await choices()).toEqual({ orders: true, general: true });
    const history = await api.app.history({ entity: 'muted_categories', actorId: who.id });
    expect(history.map(({ action }) => action).sort()).toEqual(['create', 'delete']);
  });

  it('stays as it is when an older app does not know a choice yet', async () => {
    await as('put', '/me/notification-preferences', { general: false }).expect(200);
    await as('put', '/me/notification-preferences', { orders: false }).expect(200);
    await as('put', '/me/notification-preferences', {}).expect(200);
    expect(await choices()).toEqual({ orders: false, general: false });
  });

  it('always includes security, which has no switch', async () => {
    await as('put', '/me/notification-preferences', { security: false }).expect(400);
    await as('put', '/me/notification-preferences', { orders: 'no' }).expect(400);
  });

  it('is part of the copy of their data, and is gone with the account [ISO 5.34]', async () => {
    await as('put', '/me/notification-preferences', { orders: false }).expect(200);
    await as('put', `/me/devices/${randomUUID()}`, details()).expect(200);
    const copy = await as('post', '/me/data', { password: PASSWORD }).expect(200);
    expect(copy.body).toMatchObject({ notifications: { phones: [{ platform: 'android' }], switchedOff: ['orders'] } });
    await as('post', '/me/erase', { password: PASSWORD }).expect(200);
    expect(await phonesOf(who)).toEqual([]);
    const [left] = await api.app.admin.query('SELECT * FROM muted_categories WHERE userId = ?', [who.id]);
    expect(left).toEqual([]);
  });
});
