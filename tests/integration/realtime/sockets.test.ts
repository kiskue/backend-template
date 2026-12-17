import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineEvent } from '../../../src/api/define-event.js';
import { V1 } from '../../../src/api/v1/index.js';
import { createContainer } from '../../../src/app/container.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { defineMessage } from '../../../src/platform/realtime/define.js';
import { createTestApi, type Person, type TestApi } from '../../support/api.js';
import { silent, until } from '../../support/jobs.js';
import { heardBy, type RunningApi, type SocketLogin, startApi } from '../../support/sockets.js';

const thingChanged = defineMessage('thing.changed', z.strictObject({ id: z.string() }));
const events = [
  defineEvent({
    name: 'thing.look',
    access: 'signed-in',
    payload: z.strictObject({ id: z.uuid() }),
    response: z.object({ id: z.string(), by: z.string() }),
    handler: ({ payload, auth }) => ({ id: payload.id, by: auth.userId, cost: 'internal' }),
  }),
  defineEvent({
    name: 'thing.move',
    access: { permission: 'users.read' },
    payload: z.strictObject({}),
    handler: () => ({ cost: 'internal' }),
  }),
  defineEvent({
    name: 'thing.break',
    access: 'signed-in',
    payload: z.strictObject({}),
    handler: () => Promise.reject(new Error('password is hunter2')),
  }),
];

let api: TestApi;
let server: RunningApi;
let ana: Person;
let bo: Person;

beforeAll(async () => {
  api = await createTestApi({}, { versions: [{ ...V1, events }] });
  [ana, bo] = [await api.person({ name: 'Ana' }), await api.person({ name: 'Bo' })];
});
beforeEach(async () => {
  await api.resetLimits();
  server = await startApi(api.container, [{ ...V1, events }]);
});
afterEach(() => server.stop());
afterAll(() => api.stop());

const tokenOf = async (who: Person) => (await api.phone(who)).tokens.accessToken;
const open = async (who: Person, at = server) => at.connect({ token: await tokenOf(who) });
/** The reason why a socket was refused. */
const refusal = async (login: SocketLogin, at = server) => {
  const error = await at.connect(login).then(
    () => new Error('It was let in'),
    (reason: Error & { data?: { code: string } }) => reason,
  );
  return (error as { data?: { code: string } }).data?.code ?? error.message;
};
const ask = (socket: Socket, name: string, payload?: unknown) =>
  socket.timeout(5000).emitWithAck(name, payload) as Promise<Record<string, unknown>>;
const send = (who: Person[], id: string) =>
  api.container.realtime.send(
    null,
    who.map((person) => person.id),
    thingChanged,
    { id },
  );
const closed = (socket: Socket) => until(() => !socket.connected, 'the socket is closed');
/** The same token, signed by us, with some parts changed. */
function changed(token: string, changes: object): string {
  const { header, payload } = jwt.decode(token, { complete: true }) as jwt.Jwt;
  const { key } = api.container.keys.signingKey();
  return jwt.sign({ ...(payload as object), ...changes }, key, { algorithm: 'RS256', keyid: header.kid ?? '' });
}

describe('opening a socket [ISO 8.5]', () => {
  it('needs the same login as the API', async () => {
    expect((await open(ana)).connected).toBe(true);
    expect(await refusal({})).toBe('UNAUTHENTICATED');
    expect(await refusal({ token: 'abc' })).toBe('TOKEN_INVALID');
    expect(await refusal({ token: changed(await tokenOf(ana), { exp: 1 }) })).toBe('TOKEN_EXPIRED');

    const phone = await api.phone(ana);
    await phone('post', '/auth/logout', { refreshToken: phone.tokens.refreshToken }).expect(200);
    expect(await refusal({ token: phone.tokens.accessToken })).toBe('SESSION_ENDED');
  });

  it('waits until two-step sign-in is set up, when the role needs it', async () => {
    const boss = await api.person({ can: ['users.write'] });
    expect(await refusal({ token: await tokenOf(boss) })).toBe('MFA_SETUP_REQUIRED');
  });

  it('works with the cookies of our own web front end, and from no other website', async () => {
    const page = await api.browser(ana);
    const all = (page.answer.headers['set-cookie'] as unknown as string[]).map((line) => line.split(';')[0] ?? '');
    const cookies = all.join('; ');
    expect((await server.connect({ cookies, origin: 'https://app.test' })).connected).toBe(true);
    for (const origin of ['https://evil.test', 'https://app.test.evil.test', 'null']) {
      // The connection itself is refused, before anybody looks at the login.
      expect(await refusal({ cookies, origin }), origin).toBe('websocket error');
    }
    expect(await refusal({ cookies, origin: 'https://app.test', token: await tokenOf(ana) })).toBe('TWO_LOGINS');
    // The browser has thrown away the cookie that lasts 10 minutes. The page now knows that it must refresh.
    const later = all.filter((cookie) => !cookie.startsWith('access=')).join('; ');
    expect(await refusal({ cookies: later, origin: 'https://app.test' })).toBe('TOKEN_EXPIRED');
  });

  it('needs an API version that still works', async () => {
    const token = await tokenOf(ana);
    expect(await refusal({ token, path: '/' })).toBe('Connect to an API version, such as /v1');
    expect(await refusal({ token, path: '/v9' })).toBe('Invalid namespace');
    const old = await startApi(api.container, [{ ...V1, sunsetAt: new Date(Date.now() - 1000) }]);
    expect(await refusal({ token }, old)).toBe('API_VERSION_RETIRED');
    await old.stop();
  });

  it('is limited per address and per person', async () => {
    const token = await tokenOf(ana);
    const all = await Promise.all(Array.from({ length: 50 }, () => server.connect({ token })));
    expect(all.every((socket) => socket.connected)).toBe(true);
    expect(await refusal({ token })).toBe('TOO_MANY_SOCKETS');

    const other = await tokenOf(bo);
    expect((await server.connect({ token: other })).connected).toBe(true);
    await api.container.redis.set('limit:address:127.0.0.1', 1200, 'PX', 60_000);
    expect(await refusal({ token: other })).toBe('websocket error');
  });

  it('closes the connection when an app leaves the version, or it would stay open without any limit', async () => {
    const socket = await open(ana);
    const { engine } = socket.io;
    const closed = new Promise((resolve) => engine.once('close', resolve));
    // What an app could send by itself. The library would also close the connection.
    engine.write('1/v1,');
    await closed;
  });
});

describe('a socket is closed', () => {
  it('when its session ends, and only then', async () => {
    const phone = await api.phone(ana);
    const [lost, kept, other] = [
      await server.connect({ token: phone.tokens.accessToken }),
      await open(ana),
      await open(bo),
    ];
    await phone('post', '/auth/logout', { refreshToken: phone.tokens.refreshToken }).expect(200);
    await closed(lost);
    expect([kept.connected, other.connected]).toEqual([true, true]);

    await api.phone(ana).then((second) => second('delete', '/me/sessions').expect(200));
    await closed(kept);
    expect(other.connected).toBe(true);
  });

  it('when its session ended exactly while it was opening', async () => {
    const { auth, sessions } = api.container;
    const slow = await startApi(api.container, [V1], {
      reload: (login) => auth.reload(login),
      async authenticate(req) {
        const caller = await auth.authenticate(req);
        if (caller) await sessions.endOwn(caller.userId, caller.sessionId, 'logout');
        return caller;
      },
    });
    await closed(await open(ana, slow));
    await slow.stop();
  });

  it('when its token expires, so a stolen token is of no use for longer', async () => {
    const token = await tokenOf(ana);
    const exp = Math.floor(Date.now() / 1000) + 3;
    const socket = await server.connect({ token: changed(token, { exp }) });
    expect(socket.connected).toBe(true);
    await closed(socket);
    expect(Date.now()).toBeGreaterThanOrEqual(exp * 1000 - 50);
  });

  it('after Redis was away, because the app then loads everything it may have missed', async () => {
    const socket = await open(ana);
    const { subscriber } = server.realtime as unknown as { subscriber: { disconnect(reconnect: boolean): void } };
    subscriber.disconnect(true);
    await closed(socket);
    const again = await open(ana);
    const heard = heardBy(again);
    send([ana], 'after');
    await until(() => heard.length > 0, 'messages arrive again');
  });
});

it('an app finds its way back by itself when its token expires, as docs/using-the-api.md shows', async () => {
  const token = await tokenOf(ana);
  const now = Math.floor(Date.now() / 1000);
  // The first one expires soon, the second already has, and the third comes from refreshing the login.
  const tokens = [changed(token, { exp: now + 3 }), changed(token, { exp: 1 })];
  const socket = io(`${server.url}/v1`, {
    transports: ['websocket'],
    reconnectionDelay: 50,
    auth: (send) => send({ token: tokens.shift() }),
  });
  let connects = 0;
  socket.on('connect', () => (connects += 1));
  socket.on('connect_error', (error) => {
    expect([socket.active, (error as unknown as { data: object }).data]).toEqual([false, { code: 'TOKEN_EXPIRED' }]);
    tokens.push(token);
    socket.connect();
  });
  await until(() => connects === 2, 'the app is connected again');
  const heard = heardBy(socket);
  send([ana], 'hello again');
  await until(() => heard.length > 0, 'the message arrived');
  socket.disconnect();
});

describe('messages', () => {
  it('reach every open app of one person, and nobody else [ISO 8.3]', async () => {
    const [phone, page, stranger] = [await open(ana), await open(ana), await open(bo)].map(heardBy);
    send([ana], 'first');
    send([ana, bo, ana], 'second');
    await until(() => stranger?.length === 1 && phone?.length === 2 && page?.length === 2, 'all have arrived');
    expect(phone).toEqual([
      ['thing.changed', { id: 'first' }],
      ['thing.changed', { id: 'second' }],
    ]);
    expect(page).toEqual(phone);
    expect(stranger).toEqual([['thing.changed', { id: 'second' }]]);
  });

  it('are sent once the change is saved, and not at all when it is undone', async () => {
    const heard = heardBy(await open(ana));
    const { db, realtime } = api.container;
    const undone = inTransaction(db, (tx) => {
      realtime.send(tx, [ana.id], thingChanged, { id: 'undone' });
      return Promise.reject(new Error('No'));
    });
    await expect(undone).rejects.toThrow('No');
    await inTransaction(db, async (tx) => {
      realtime.send(tx, [ana.id], thingChanged, { id: 'saved' });
      await wait(200);
      expect(heard).toEqual([]);
    });
    await until(() => heard.length > 0, 'the message arrived');
    expect(heard).toEqual([['thing.changed', { id: 'saved' }]]);
  });

  it('reach people on every API process, also from the worker', async () => {
    const second = await startApi(api.container);
    const heard = [await open(ana), await open(ana, second)].map(heardBy);
    const worker = await createContainer(api.app.config, 'worker', { db: api.app.db, logger: silent });
    worker.realtime.send(null, [ana.id], thingChanged, { id: 'from the worker' });
    await until(() => heard.every((list) => list.length === 1), 'both have it');
    await worker.close();
    await second.stop();
  });

  it('contain only what was described', () => {
    const order = { id: '1', cardNumber: '4111' };
    expect(() => api.container.realtime.send(null, [ana.id], thingChanged, order)).toThrow('cardNumber');
  });
});

describe('events from an app', () => {
  it('are checked like a request, and answered like one', async () => {
    const socket = await open(ana);
    const id = randomUUID();
    expect(await ask(socket, 'thing.look', { id })).toEqual({
      success: true,
      message: 'OK',
      data: { id, by: ana.id },
    });
    const wrong = [{ id: 'abc' }, { id, extra: 1 }, undefined, 'text', null, [id]];
    for (const payload of wrong) {
      expect(await ask(socket, 'thing.look', payload)).toMatchObject({ success: false, code: 'VALIDATION_FAILED' });
    }
    expect(await ask(socket, 'thing.unknown')).toMatchObject({
      code: 'NOT_FOUND',
      requestId: expect.any(String) as string,
    });
    const broken = await ask(socket, 'thing.break', {});
    expect(broken).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(JSON.stringify(broken)).not.toContain('hunter2');
  });

  it('follow the rights that a person has now, not those from when the socket opened [ISO 5.18]', async () => {
    const editor = await api.person({ can: ['users.read'] });
    const socket = await open(editor);
    expect(await ask(socket, 'thing.move', {})).toEqual({ success: true, message: 'OK', data: null });
    await api.app.admin.query('DELETE FROM user_roles WHERE userId = ?', [editor.id]);
    expect(await ask(socket, 'thing.move', {})).toMatchObject({ success: false, code: 'FORBIDDEN' });
    const [entry] = await api.app.history({ action: 'access.refused', actorId: editor.id });
    expect(entry?.changes ?? entry?.details).toMatchObject({ route: 'EVENT thing.move' });
  });

  it('are limited, and an app that floods us is cut off [ISO 8.6]', async () => {
    const socket = await open(ana);
    const payload = { id: randomUUID() };
    const answers = await Promise.all(Array.from({ length: 125 }, () => ask(socket, 'thing.look', payload)));
    expect(answers.filter(({ success }) => success)).toHaveLength(120);
    expect(answers.at(-1)).toMatchObject({ code: 'RATE_LIMITED', error: { retryAfter: expect.any(Number) as number } });
    for (let count = 0; count < 200; count += 1) socket.emit('thing.look', payload);
    await closed(socket);
  });
});

describe('REALTIME=off', () => {
  it('sends nothing', async () => {
    const { config } = api.app;
    const off = await createContainer({ ...config, app: { ...config.app, realtime: false } }, 'worker', {
      db: api.app.db,
      logger: silent,
    });
    const publish = vi.spyOn(off.redis, 'publish');
    off.realtime.send(null, [ana.id], thingChanged, { id: '1' });
    off.realtime.endSessions(['1']);
    expect(publish).not.toHaveBeenCalled();
    await off.close();
  });
});
