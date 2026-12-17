import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineRoute } from '../../../src/api/define-route.js';
import { V1 } from '../../../src/api/v1/index.js';
import { conflict } from '../../../src/platform/errors.js';
import { IdempotencyKey } from '../../../src/platform/http/idempotency-key.entity.js';
import { idParams } from '../../../src/platform/http/validate.js';
import { type Call, createTestApi, PASSWORD, type Person, type TestApi } from '../../support/api.js';

/** What the handler did, so a test can see that something happened once. */
let made: { newId: string; amount: number }[] = [];
let duringWork: (newId: string) => Promise<void> | void = () => undefined;

const routes = [
  ...V1.routes,
  defineRoute({
    method: 'post',
    path: '/boxes/:id/parcels',
    summary: 'Send',
    tag: 'Test',
    access: 'signed-in',
    idempotent: true,
    params: idParams,
    body: z.strictObject({ amount: z.int(), note: z.string().optional() }),
    response: z.object({ id: z.uuid(), amount: z.int(), at: z.date() }),
    status: 201,
    async handler({ body, newId }) {
      await duringWork(newId);
      made.push({ newId, amount: body.amount });
      return { data: { id: newId, amount: body.amount, at: new Date() }, message: 'Sent' };
    },
  }),
];

const BOX = '/boxes/0197a3f0-0000-7000-8000-000000000001/parcels';

let api: TestApi;
let who: Person;
let as: Call;
beforeAll(async () => {
  api = await createTestApi({}, { versions: [{ name: 'v1', routes }] });
  who = await api.person();
  as = await api.phone(who);
});
beforeEach(() => {
  made = [];
  duringWork = () => undefined;
});
afterAll(() => api.stop());

const send = (key: string, body: object = { amount: 5 }, path = BOX, by = as) =>
  by('post', path, body).set('Idempotency-Key', key);
const codeOf = (res: { body: unknown }) => (res.body as { code: string }).code;

describe('a request with an Idempotency-Key', () => {
  it('happens once, and gives the first answer again', async () => {
    const key = randomUUID();
    const first = await send(key).expect(201);
    const second = await send(key).expect(201);
    expect(made).toHaveLength(1);
    expect(second.body).toEqual(first.body);
    expect(first.headers).not.toHaveProperty('idempotent-replayed');
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect((first.body as { data: { id: string } }).data.id).toBe(made[0]?.newId);
  });

  it('is refused without a usable key', async () => {
    const without = await as('post', BOX, { amount: 5 }).expect(400);
    expect(codeOf(without)).toBe('IDEMPOTENCY_KEY_MISSING');
    for (const key of ['short', 'x'.repeat(101), 'has a space in the middle']) {
      expect(codeOf(await send(key).expect(400)), key).toBe('IDEMPOTENCY_KEY_MISSING');
    }
    expect(made).toEqual([]);
  });

  it('takes a key in quotes as the same key, as the standard writes it', async () => {
    const key = randomUUID();
    await send(`"${key}"`).expect(201);
    await send(key).expect(201);
    expect(made).toHaveLength(1);
  });

  it('is refused when the key was used for something else', async () => {
    const key = randomUUID();
    await send(key, { amount: 5, note: 'a' }).expect(201);
    const others = [
      await send(key, { amount: 6, note: 'a' }),
      await send(key, { amount: 5 }),
      await send(key, { amount: 5, note: 'a' }, BOX.replace('0001/', '0002/')),
    ];
    expect(others.map((res) => [res.status, codeOf(res)])).toEqual(Array(3).fill([422, 'IDEMPOTENCY_KEY_REUSED']));
    // The same fields in another order are the same request.
    await send(key, { note: 'a', amount: 5 }).expect(201);
    expect(made).toHaveLength(1);
  });

  it('happens once when it arrives 20 times at the same moment', async () => {
    const key = randomUUID();
    duringWork = () => new Promise((resolve) => setTimeout(resolve, 200));
    const answers = await Promise.all(Array.from({ length: 20 }, () => send(key)));
    expect(made).toHaveLength(1);
    const busy = answers.filter((res) => res.status === 409);
    expect(answers.filter((res) => res.status === 201).length + busy.length).toBe(20);
    expect(busy.length).toBeGreaterThan(0);
    for (const res of busy) {
      expect(codeOf(res)).toBe('REQUEST_IN_PROGRESS');
      expect(res.headers['retry-after']).toBe('2');
    }
  });

  it('can be corrected after it was refused, with the same key', async () => {
    const key = randomUUID();
    duringWork = () => {
      throw conflict('SOLD_OUT', 'Sold out');
    };
    expect(codeOf(await send(key, { amount: 5 }).expect(409))).toBe('SOLD_OUT');
    duringWork = () => undefined;
    await send(key, { amount: 4 }).expect(201);
    expect(codeOf(await send(key, { amount: 5 }).expect(422))).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(made.map(({ amount }) => amount)).toEqual([4]);
  });

  it('runs again after it broke, with the same ID for the new record', async () => {
    const key = randomUUID();
    let broken = '';
    duringWork = (newId) => {
      broken = newId;
      throw new Error('The database is gone');
    };
    await send(key, { amount: 5 }).expect(500);
    // Nobody knows how far it came, so it can only be the same request.
    expect(codeOf(await send(key, { amount: 4 }).expect(422))).toBe('IDEMPOTENCY_KEY_REUSED');
    duringWork = () => {
      throw conflict('SOLD_OUT', 'Sold out');
    };
    await send(key, { amount: 5 }).expect(409);
    expect(codeOf(await send(key, { amount: 4 }).expect(422))).toBe('IDEMPOTENCY_KEY_REUSED');
    duringWork = () => undefined;
    await send(key, { amount: 5 }).expect(201);
    expect(made).toEqual([{ newId: broken, amount: 5 }]);
    const saved = await api.container.db.getRepository(IdempotencyKey).findOneByOrFail({ id: broken });
    expect(saved).toMatchObject({ status: 201, busyUntil: null });
  });

  it('can be sent again when the server died halfway, but not before its time is over', async () => {
    const key = randomUUID();
    await send(key).expect(201);
    const [{ newId = '' } = {}] = made;
    // As if the process stopped after saving the parcel, but before saving the answer.
    const died = 'UPDATE idempotency_keys SET status = NULL, answer = NULL, busyUntil = ? WHERE id = ?';
    await api.app.admin.query(died, [new Date(Date.now() + 60_000), newId]);
    expect(codeOf(await send(key).expect(409))).toBe('REQUEST_IN_PROGRESS');
    await api.app.admin.query(died, [new Date(Date.now() - 1), newId]);
    await send(key).expect(201);
    // The handler gets the same ID, so it finds the parcel instead of making a second one.
    expect(made.map((parcel) => parcel.newId)).toEqual([newId, newId]);
  });

  it('keeps the answer of the request that took over, when the slow first one still finishes', async () => {
    const key = randomUUID();
    let release = () => undefined as void;
    let started = () => undefined as void;
    const isStarted = new Promise<void>((resolve) => (started = resolve));
    duringWork = () => {
      duringWork = () => undefined;
      started();
      return new Promise<void>((resolve) => (release = resolve));
    };
    const slow = send(key).then((res) => res);
    await isStarted;
    await api.app.admin.query('UPDATE idempotency_keys SET busyUntil = ? WHERE status IS NULL', [new Date(0)]);
    const second = await send(key).expect(201);
    release();
    await slow;
    expect((await send(key).expect(201)).body).toEqual(second.body);
  });

  it('never meets the key of somebody else [ISO 8.3]', async () => {
    const key = randomUUID();
    const other = await api.phone(await api.person());
    const mine = await send(key, { amount: 1 }).expect(201);
    const theirs = await send(key, { amount: 2 }, BOX, other).expect(201);
    expect(made.map(({ amount }) => amount)).toEqual([1, 2]);
    expect(theirs.body).not.toEqual(mine.body);
  });

  it('is stored without a readable key or answer, and goes away with the account [ISO 8.10, 8.24]', async () => {
    const person = await api.person();
    const phone = await api.phone(person);
    const key = randomUUID();
    await send(key, { amount: 7 }, BOX, phone).expect(201);
    const read = async () =>
      (await api.app.admin.query('SELECT * FROM idempotency_keys WHERE userId = ?', [person.id]))[0] as object[];
    const [row] = await read();
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(key);
    expect((row as { answer: string }).answer).toMatch(/^v1\.k1\./);
    await phone('post', '/me/erase', { password: PASSWORD }).expect(200);
    expect(await read()).toEqual([]);
  });
});

describe('a route that happens once', () => {
  const base = { method: 'post', path: '/x', summary: 'x', tag: 'x', response: z.null(), idempotent: true } as const;
  const handler = () => ({ data: null });

  it('must know who sends it, so keys of strangers can never meet', async () => {
    const { unitApp } = await import('../../support/http.js');
    const open = defineRoute({ ...base, access: 'public', handler });
    expect(() => unitApp({ versions: [{ name: 'v1', routes: [open as never] }] })).toThrow(/only be idempotent/);
  });

  it('says in the API description that it needs the header', async () => {
    const { buildOpenApi } = await import('../../../src/platform/http/openapi.js');
    const json = JSON.stringify(buildOpenApi({ name: 'v1', routes }, 'Test'));
    expect(json.match(/"name":"Idempotency-Key","in":"header","required":true/g)).toHaveLength(
      routes.filter((route) => route.idempotent).length,
    );
  });
});
