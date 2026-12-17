import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HANDLERS } from '../../../src/jobs/index.js';
import { Session } from '../../../src/modules/auth/session.entity.js';
import { defineNotification } from '../../../src/modules/notifications/define.js';
import { PushDevice } from '../../../src/modules/notifications/notification.entity.js';
import { sha256Hex } from '../../../src/platform/crypto.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { OutboxMessage } from '../../../src/platform/jobs/outbox-message.entity.js';
import { JobWorker } from '../../../src/platform/jobs/worker.js';
import { createTestApi, PASSWORD, type Person, type TestApi } from '../../support/api.js';
import { createFakeExpo, newPushToken } from '../../support/fake-expo.js';
import { until } from '../../support/jobs.js';

const paid = defineNotification<{ id: string; amount: string }>({
  category: 'orders',
  screen: 'order',
  en: { title: 'Payment received', push: 'Your order is paid.', inbox: ({ amount }) => `We received ${amount}.` },
  fil: { title: 'Natanggap ang bayad', push: 'Bayad na ito.', inbox: ({ amount }) => `Natanggap ang ${amount}.` },
});
const warning = defineNotification({
  category: 'security',
  screen: 'devices',
  en: { title: 'Look at this', push: 'Something happened.', inbox: 'Something happened.' },
  fil: { title: 'Tingnan ito', push: 'May nangyari.', inbox: 'May nangyari.' },
});

const ACCESS_TOKEN = 'expo-value';
const OPS = 'ops@company.test';
const logged: string[] = [];
const logger = pino({ level: 'trace' }, { write: (line: string) => void logged.push(line) });
let expo: ReturnType<typeof createFakeExpo>;
let api: TestApi;
/** Of every phone in the test that runs. */
let pushTokens: string[] = [];

beforeAll(async () => {
  const env = { PUSH_PROVIDER: 'expo', EXPO_ACCESS_TOKEN: ACCESS_TOKEN };
  api = await createTestApi(env, { parts: { fetch: (...call) => expo.fetch(...call), logger } });
});
beforeEach(async () => {
  expo = createFakeExpo(ACCESS_TOKEN);
  pushTokens = [];
  logged.length = 0;
  api.emails.length = 0;
  const reasons = ['UNAUTHORIZED', 'InvalidCredentials', 'MismatchSenderId', 'MessageTooBig', 'UNREADABLE_ANSWER'];
  await api.container.redis.del(reasons.map((reason) => `alert:push.refused.${reason}`));
  await api.app.admin.query('DELETE FROM outbox_messages');
  await api.resetLimits();
});
afterEach(() => {
  // Expo repeats them in what it answers. Whoever has one could show something on that phone.
  for (const token of pushTokens) {
    expect(JSON.stringify([logged, api.emails])).not.toContain(/\[(.*)\]/.exec(token)?.[1]);
  }
});
afterAll(() => api.stop());

async function phoneOf(who: Person, details: { language?: string; deviceId?: string; pushToken?: string } = {}) {
  const as = await api.phone(who);
  const { deviceId = randomUUID(), pushToken = newPushToken(), language = 'en' } = details;
  const register = async (token: string) => {
    pushTokens.push(token);
    const body = { pushToken: token, platform: 'android', appVersion: '1.0.0', language };
    await as('put', `/me/devices/${deviceId}`, body).expect(200);
  };
  await register(pushToken);
  return { who, as, deviceId, pushToken, register };
}
type Phone = Awaited<ReturnType<typeof phoneOf>>;
const newPhone = async () => phoneOf(await api.person());

const tell = (phones: Phone | Phone[], kind: 'paid' | 'warning' = 'paid') =>
  inTransaction(api.container.db, (tx) => {
    const { notifications } = api.container;
    const people = [phones].flat().map(({ who }) => who.id);
    if (kind === 'warning') return notifications.tell(tx, people, warning, {});
    return notifications.tell(tx, people, paid, { id: randomUUID(), amount: '₱199.50' });
  });
const jobsLeft = () => api.container.db.getRepository(OutboxMessage).find();
const startWorker = (failures: unknown[] = []) =>
  new JobWorker({
    ...api.container,
    services: api.container,
    handlers: HANDLERS,
    schedules: [],
    onFailure: (failure) => Promise.resolve(void failures.push(failure)),
    tickMs: 100,
  });
const arrivedAt = () => expo.arrived.map(({ to }) => to);
const PASSWORD_TITLE = 'Your password was changed';
const MFA_TITLE = 'Two-step sign-in changed';
const isRegistered = ({ who }: Phone) => api.container.db.getRepository(PushDevice).existsBy({ userId: who.id });

describe('a push', () => {
  it('has the short text and says what to open, but nothing about the person or the amount [ISO 5.14, 8.12]', async () => {
    const { who, as, pushToken } = await newPhone();
    const id = randomUUID();
    await inTransaction(api.container.db, (tx) =>
      api.container.notifications.tell(tx, who.id, paid, { id, amount: '₱199.50' }),
    );
    // Nobody waits for Expo while the change is saved.
    expect(expo.requests).toEqual([]);
    await api.runJobs();
    const { data } = (await as('get', '/me/notifications').expect(200)).body as { data: { id: string }[] };
    const notificationId = data[0]?.id;
    expect(expo.arrived).toEqual([
      {
        to: pushToken,
        title: 'Payment received',
        body: 'Your order is paid.',
        data: { notificationId, userId: who.id, screen: 'order', id },
        channelId: 'orders',
        sound: 'default',
        priority: 'high',
        badge: 1,
        // For 3 days, if the phone is off. Otherwise it would be 4 weeks.
        ttl: 259_200,
        // When the same one arrives twice, the phone shows it once.
        tag: notificationId,
        collapseId: notificationId,
      },
    ]);
  });

  it('is in the language of each phone, and has the number of unread entries', async () => {
    const who = await api.person();
    const english = await phoneOf(who);
    const filipino = await phoneOf(who, { language: 'fil' });
    await tell(english);
    await api.runJobs();
    await tell(english, 'warning');
    await api.runJobs();
    const textsOn = (phone: Phone) =>
      expo.arrived.filter(({ to }) => to === phone.pushToken).map(({ title, body, badge }) => [title, body, badge]);
    expect(textsOn(english)).toEqual([
      ['Payment received', 'Your order is paid.', 1],
      ['Look at this', 'Something happened.', 2],
    ]);
    expect(textsOn(filipino)).toEqual([
      ['Natanggap ang bayad', 'Bayad na ito.', 1],
      ['Tingnan ito', 'May nangyari.', 2],
    ]);
  });

  it('goes to Expo in groups of 100', async () => {
    const phone = await newPhone();
    // Directly in the database, because 250 sign-ins take too long.
    await inTransaction(api.container.db, async (tx) => {
      const session = await tx.findOneByOrFail(Session, { userId: phone.who.id });
      const device = await tx.findOneByOrFail(PushDevice, { userId: phone.who.id });
      const more = Array.from({ length: 249 }, () => ({ sessionId: randomUUID(), pushToken: newPushToken() }));
      pushTokens.push(...more.map(({ pushToken }) => pushToken));
      await tx.insert(
        Session,
        more.map(({ sessionId }) => ({ ...session, id: sessionId })),
      );
      await tx.save(
        more.map(({ sessionId, pushToken }) =>
          Object.assign(new PushDevice(), device, {
            ...{ id: randomUUID(), deviceId: randomUUID(), sessionId, pushToken, tokenHash: sha256Hex(pushToken) },
          }),
        ),
      );
    });
    await tell(phone);
    await api.runJobs();
    expect(expo.requests.map(({ length }) => length).sort()).toEqual([100, 100, 50]);
    expect(arrivedAt().sort()).toEqual([...pushTokens].sort());
  });

  it('is sent once with two workers', async () => {
    const phones = [await newPhone(), await newPhone()];
    const failures: unknown[] = [];
    const workers = [startWorker(failures), startWorker(failures)];
    try {
      for (let i = 0; i < 5; i += 1) await tell(phones);
      // Then only the question what became of them is left, and it waits for 15 minutes.
      await until(async () => {
        const jobs = await jobsLeft();
        return jobs.length === 5 && jobs.every(({ type }) => type === 'push.check');
      }, 'all pushes are sent');
    } finally {
      await Promise.all(workers.map((worker) => worker.close()));
    }
    expect(expo.arrived).toHaveLength(10);
    expect(new Set(expo.arrived.map(({ tag }) => tag)).size).toBe(10);
    expect(failures).toEqual([]);
    const minutes = (await jobsLeft()).map(({ runAt }) => Math.round((runAt.getTime() - Date.now()) / 60_000));
    expect(minutes).toEqual([15, 15, 15, 15, 15]);
  });
});

describe('a push is not sent', () => {
  it('for a change that was not saved', async () => {
    const phone = await newPhone();
    const failed = inTransaction(api.container.db, async (tx) => {
      await api.container.notifications.tell(tx, phone.who.id, warning, {});
      throw new Error('not saved after all');
    });
    await expect(failed).rejects.toThrow('not saved after all');
    expect(await jobsLeft()).toEqual([]);
    await tell(phone, 'warning');
    expect(await jobsLeft()).toHaveLength(1);
  });

  const changes: Record<string, (phone: Phone) => Promise<unknown>> = {
    'after signing out': ({ as }) =>
      api.call('post', '/auth/logout', { refreshToken: as.tokens.refreshToken }).expect(200),
    'after the session was ended on another device': async ({ who }) =>
      (await api.phone(who))('delete', '/me/sessions').expect(200),
    'after the person was disabled': ({ who }) =>
      api.container.users.update({ userId: randomUUID(), permissions: new Set() }, who.id, { disabled: true }),
    'after the account was erased': ({ who }) =>
      api.container.users.erase({ userId: randomUUID(), permissions: new Set() }, who.id),
    'after the phone was removed': ({ as, deviceId }) => as('delete', `/me/devices/${deviceId}`).expect(200),
    'after the person switched it off': ({ as }) =>
      as('put', '/me/notification-preferences', { orders: false }).expect(200),
  };
  it.each(Object.entries(changes))('%s, whether it was planned before or not [ISO 8.12]', async (_when, change) => {
    const phone = await newPhone();
    await tell(phone);
    expect(await jobsLeft()).toHaveLength(1);
    await change(phone);
    await api.runJobs();
    await tell(phone);
    expect(await jobsLeft()).toEqual([]);
    expect(expo.requests).toEqual([]);
  });

  it('after the session expired by itself', async () => {
    const phone = await newPhone();
    await tell(phone);
    expect(await jobsLeft()).toHaveLength(1);
    const past = new Date(Date.now() - 1000);
    await api.container.db.getRepository(Session).update({ userId: phone.who.id }, { expiresAt: past });
    await api.runJobs();
    expect(expo.requests).toEqual([]);
  });

  it('to somebody who read the message in the meantime', async () => {
    const phone = await newPhone();
    await tell(phone);
    expect(await jobsLeft()).toHaveLength(1);
    await phone.as('post', '/me/notifications/read-all').expect(200);
    await api.runJobs();
    expect(expo.requests).toEqual([]);
  });

  it('to the person before, when a phone changed hands', async () => {
    const first = await newPhone();
    await tell(first);
    // They signed out without a connection, so for the server their session is still open.
    const second = await phoneOf(await api.person(), first);
    await tell([first, second]);
    await api.runJobs();
    expect(expo.arrived.map(({ to, data }) => [to, data.userId])).toEqual([[first.pushToken, second.who.id]]);
  });

  it('but security always is, also to somebody who switched everything off', async () => {
    const phone = await newPhone();
    await phone.as('put', '/me/notification-preferences', { orders: false, general: false }).expect(200);
    await tell(phone, 'warning');
    await api.runJobs();
    expect(arrivedAt()).toEqual([phone.pushToken]);
  });
});

describe('messages about security [ISO 8.16]', () => {
  const sixTimes = async (request: () => Promise<unknown>) => {
    for (let i = 0; i < 6; i += 1) await request();
  };
  const wrong = 'not the right password';
  const cases: [string, (phone: Phone) => Promise<unknown>, title: string, screen: string, text: string][] = [
    [
      'somebody signs in on another device',
      async ({ who }) => {
        const body = { email: who.email, password: PASSWORD };
        const first = await api.call('post', '/auth/login', body).set('X-Client', 'shop-web/2.1.0').expect(200);
        const { challenge } = (first.body as { data: { challenge: string } }).data;
        const second = api.call('post', '/auth/login/code', { challenge, code: await who.code() });
        await second.set('X-Client', 'shop-web/2.1.0').expect(200);
      },
      'New sign-in',
      'devices',
      'shop-web 2.1.0',
    ],
    [
      'the password changes',
      ({ as }) => as('post', '/me/password', { currentPassword: PASSWORD, password: `${PASSWORD}!` }).expect(200),
      'Your password was changed',
      'inbox',
      'All other devices were signed out',
    ],
    [
      'two-step sign-in changes',
      async ({ as, who }) => as('post', '/me/mfa/recovery-codes', { code: await who.code() }).expect(200),
      'Two-step sign-in changed',
      'inbox',
      'given new recovery codes',
    ],
    [
      'somebody guesses codes',
      ({ as }) => sixTimes(() => as('post', '/me/mfa/check', { code: '000000' })),
      'Someone may know your password',
      'inbox',
      'several wrong codes',
    ],
    [
      'somebody guesses the password on a device that is signed in',
      ({ as }) => sixTimes(() => as('post', '/me/password', { currentPassword: wrong, password: wrong })),
      'Someone may be using your account',
      'devices',
      'several wrong passwords',
    ],
  ];
  it.each(cases)('arrive when %s', async (_what, happen, title, screen, text) => {
    const phone = await phoneOf(await api.person({ mfa: true }));
    await happen(phone);
    await api.runJobs();
    const entries = (await phone.as('get', '/me/notifications').expect(200)).body as { data: object[] };
    const target = { screen, id: null };
    expect(entries.data).toEqual([expect.objectContaining({ category: 'security', title, target })]);
    expect(entries.data[0]).toMatchObject({ text: expect.stringContaining(text) as string });
    expect(expo.arrived).toEqual([expect.objectContaining({ to: phone.pushToken, channelId: 'security', title })]);
    expect(api.subjectsTo(phone.who.email)).toHaveLength(1);
  });

  const newPassword = { currentPassword: PASSWORD, password: `${PASSWORD}!` };
  // Somebody else may have made the change, so the person hears about it on each phone that it signs out.
  const signingOut: [string, { mfa?: boolean }, (first: Phone) => Promise<unknown>, string, boolean][] = [
    ['the password changes', {}, ({ as }) => as('post', '/me/password', newPassword).expect(200), PASSWORD_TITLE, true],
    [
      'somebody chooses a new password with the link in an email',
      {},
      async ({ who }) => {
        await api.call('post', '/auth/forgot-password', { email: who.email }).expect(202);
        const token = await api.linkTo(who.email);
        await api.call('post', '/auth/reset-password', { token, password: newPassword.password }).expect(200);
      },
      PASSWORD_TITLE,
      false,
    ],
    [
      'two-step sign-in is turned on',
      {},
      async ({ as, who }) => {
        await as('post', '/me/mfa/setup', { password: PASSWORD }).expect(200);
        await as('post', '/me/mfa/confirm', { code: await who.code() }).expect(200);
      },
      MFA_TITLE,
      true,
    ],
    [
      'an admin turns two-step sign-in off',
      { mfa: true },
      ({ who }) => api.container.users.removeMfa({ userId: randomUUID(), permissions: new Set() }, who.id),
      MFA_TITLE,
      false,
    ],
  ];
  it.each(signingOut)(
    'reach the phones that it signs out when %s, once, and nothing after it',
    async (_what, options, change, title, firstStays) => {
      const who = await api.person(options);
      const [first, second] = [await phoneOf(who), await phoneOf(who)];
      await change(first);
      await second.as('get', '/me').expect(401);
      await api.runJobs();
      const arrived = expo.arrived.map((message) => `${message.to} ${message.title}`);
      expect(arrived.sort()).toEqual([`${first.pushToken} ${title}`, `${second.pushToken} ${title}`].sort());
      await tell(first);
      await api.runJobs();
      expect(arrivedAt().slice(2)).toEqual(firstStays ? [first.pushToken] : []);
    },
  );

  it('do not reach a phone that was signed out before, or that somebody else signed in on before it went out', async () => {
    const who = await api.person();
    const [here, left, expired, given] = [
      await phoneOf(who),
      await phoneOf(who),
      await phoneOf(who),
      await phoneOf(who),
    ];
    await api.call('post', '/auth/logout', { refreshToken: left.as.tokens.refreshToken }).expect(200);
    const { sessionId } = await api.container.db
      .getRepository(PushDevice)
      .findOneByOrFail({ deviceId: expired.deviceId });
    await api.container.db.getRepository(Session).update({ id: sessionId }, { expiresAt: new Date(Date.now() - 1000) });
    await here.as('post', '/me/password', newPassword).expect(200);
    await phoneOf(await api.person(), { pushToken: given.pushToken });
    await api.runJobs();
    expect(arrivedAt()).toEqual([here.pushToken]);
  });

  it('say in Filipino what changed too', async () => {
    const phone = await phoneOf(await api.person({ mfa: true }), { language: 'fil' });
    await phone.as('post', '/me/mfa/disable', { password: PASSWORD, code: await phone.who.code() }).expect(200);
    await api.runJobs();
    const entries = (await phone.as('get', '/me/notifications?language=fil').expect(200)).body as { data: object[] };
    expect(entries.data).toEqual([
      expect.objectContaining({
        title: 'Nabago ang two-step sign-in',
        text: expect.stringMatching(/^Na-off ang two-step sign-in/) as string,
      }),
    ]);
    expect(expo.arrived).toEqual([expect.objectContaining({ title: 'Nabago ang two-step sign-in' })]);
  });
});

describe('when Expo can not deliver', () => {
  it('one wrong token, or an app of another Expo project, does not stop the others', async () => {
    const phones: Phone[] = [];
    for (let i = 0; i < 7; i += 1) phones.push(await newPhone());
    const [, wrong, , other, another] = phones.map(({ pushToken }) => pushToken) as [
      string,
      string,
      string,
      string,
      string,
    ];
    expo.malformed.add(wrong);
    expo.otherProject.add(other).add(another);
    await tell(phones);
    await api.runJobs();
    expect(arrivedAt().sort()).toEqual(pushTokens.filter((token) => token !== wrong).sort());
  });

  it('it goes out later, except to whoever signed out, read it or switched it off by then', async () => {
    const [waits, leaves, reads, mutes] = [await newPhone(), await newPhone(), await newPhone(), await newPhone()];
    await tell([waits, leaves, reads, mutes]);
    for (const status of [503, 429]) {
      expo.answerOnce(status, 'TRY_LATER');
      await expect(api.runJobs()).rejects.toThrow(`Expo answered TRY_LATER`);
    }
    await api.call('post', '/auth/logout', { refreshToken: leaves.as.tokens.refreshToken }).expect(200);
    await reads.as('post', '/me/notifications/read-all').expect(200);
    await mutes.as('put', '/me/notification-preferences', { orders: false }).expect(200);
    expect(expo.arrived).toEqual([]);
    await api.runJobs();
    expect(arrivedAt()).toEqual([waits.pushToken]);
  });

  it.each(['refuseNow', 'refuseLater'] as const)('it forgets a phone without the app (%s)', async (when) => {
    const [gone, stays] = [await newPhone(), await newPhone()];
    expo[when].set(gone.pushToken, 'DeviceNotRegistered');
    await tell([gone, stays]);
    await api.runJobs();
    expect([await isRegistered(gone), await isRegistered(stays)]).toEqual([false, true]);
    expo.arrived.length = 0;
    await tell([gone, stays]);
    await api.runJobs();
    expect(arrivedAt()).toEqual([stays.pushToken]);
  });

  it.each<[string, (phone: Phone) => Promise<unknown>]>([
    ['got another token', ({ register }) => register(newPushToken())],
    // An iPhone keeps its token when somebody removes the app and installs it again. The app can even still be signed in.
    ['registered again with the same token', ({ register, pushToken }) => register(pushToken)],
    ['signed in again with the same token', ({ who, deviceId, pushToken }) => phoneOf(who, { deviceId, pushToken })],
  ])('it keeps a phone that %s before the answer about an earlier push', async (_what, again) => {
    const phone = await newPhone();
    expo.refuseLater.set(phone.pushToken, 'DeviceNotRegistered');
    expo.beforeReceipts = () => again(phone);
    await tell(phone);
    await api.runJobs();
    expo.refuseLater.clear();
    expo.beforeReceipts = undefined;
    await tell(phone);
    await api.runJobs();
    expect(arrivedAt()).toEqual([phone.pushToken, pushTokens.at(-1)]);
  });

  it.each(['refuseNow', 'refuseLater'] as const)('it does not say why, and nobody gets it again (%s)', async (when) => {
    const [odd, gone, good] = [await newPhone(), await newPhone(), await newPhone()];
    expo[when].set(odd.pushToken, undefined).set(gone.pushToken, 'DeviceNotRegistered');
    await tell([odd, gone, good]);
    await api.runJobs();
    expect(expo.requests).toHaveLength(1);
    expect([await isRegistered(odd), await isRegistered(gone), await isRegistered(good)]).toEqual([true, false, true]);
  });

  it.each([
    ['another number of tickets', '{"data":[{"status":"ok","id":"1"}]}'],
    ['something without tickets', '{"fine":true}'],
    ['a web page', '<p>Welcome</p>'],
  ])('it answers with %s, and nobody gets it again', async (_what, text) => {
    expo.answerWith(text);
    await tell([await newPhone(), await newPhone()]);
    await api.runJobs();
    expect(expo.requests).toHaveLength(1);
    expect(api.subjectsTo(OPS)).toEqual(['[test] Test Shop: Pushes to phones are refused']);
    expect(api.emails.at(-1)?.text).toContain('UNREADABLE_ANSWER');
  });

  it('it stops halfway, and what it has is not sent again', async () => {
    const phones = [await newPhone(), await newPhone(), await newPhone(), await newPhone()];
    let wrong = '';
    expo.beforeSend = () => {
      wrong ||= expo.requests[0]?.at(-1)?.to ?? '';
      return Promise.resolve(expo.malformed.add(wrong));
    };
    // It refuses the whole group because of the wrong one, takes the first half, and is then too busy.
    expo.answerOnce(503, 'TRY_LATER', 2);
    await tell(phones);
    await api.runJobs();
    expect(arrivedAt().sort()).toEqual(pushTokens.filter((token) => token !== wrong).sort());
  });

  it('it is slow, and emails do not wait behind the pushes', async () => {
    const phone = await newPhone();
    let answer = () => undefined as void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    expo.beforeSend = () => answered;
    for (let i = 0; i < 12; i += 1) await tell(phone);
    const worker = startWorker();
    try {
      await until(() => expo.requests.length >= 3, 'the first pushes are on their way');
      await api.call('post', '/auth/forgot-password', { email: phone.who.email }).expect(202);
      await until(() => api.subjectsTo(phone.who.email).length > 0, 'the email', 5000);
      expect(expo.requests).toHaveLength(3);
    } finally {
      answer();
      await worker.close();
    }
  });

  it('it asks again later what became of them', async () => {
    const phone = await newPhone();
    expo.refuseLater.set(phone.pushToken, 'DeviceNotRegistered');
    expo.beforeReceipts = () => {
      expo.beforeReceipts = undefined;
      return Promise.reject(new TypeError('fetch failed'));
    };
    await tell(phone);
    await expect(api.runJobs()).rejects.toThrow('fetch failed');
    expect(await isRegistered(phone)).toBe(true);
    await api.runJobs();
    expect(await isRegistered(phone)).toBe(false);
    expect(expo.requests).toHaveLength(1);
  });

  // Expo names the code, and not the status that comes with it.
  it.each([400, 401, 403])(
    'you get one email when it refuses the access token (%i), and the push goes out once that is corrected',
    async (status) => {
      const phones = [await newPhone(), await newPhone()];
      for (let i = 0; i < 2; i += 1) expo.answerOnce(status, 'UNAUTHORIZED');
      await tell(phones);
      for (let i = 0; i < 2; i += 1) await expect(api.runJobs()).rejects.toThrow('Expo answered UNAUTHORIZED');
      expect(api.subjectsTo(OPS)).toEqual(['[test] Test Shop: Pushes to phones are refused']);
      expect(api.emails.at(-1)?.text).toContain('UNAUTHORIZED');
      await api.runJobs();
      expect(arrivedAt().sort()).toEqual([...pushTokens].sort());
    },
  );

  it('you get one email a day for each reason', async () => {
    const [android, iphone] = [await newPhone(), await newPhone()];
    expo.refuseLater.set(android.pushToken, 'MismatchSenderId').set(iphone.pushToken, 'InvalidCredentials');
    for (const phone of [android, android, iphone]) {
      await tell(phone);
      await api.runJobs();
    }
    const texts = api.emails.filter(({ to }) => to === OPS).map(({ text }) => text);
    expect(texts).toEqual([expect.stringContaining('MismatchSenderId'), expect.stringContaining('InvalidCredentials')]);
    for (const text of texts) expect(text).toContain('not repeated for 24 hours');
  });

  it('you get an email when nobody gets it, whatever the reason is', async () => {
    const phones = [await newPhone(), await newPhone()];
    for (const { pushToken } of phones) expo.refuseLater.set(pushToken, 'MessageTooBig');
    await tell(phones);
    await api.runJobs();
    expect(api.emails.map(({ text }) => text)).toEqual([expect.stringContaining('MessageTooBig')]);
  });

  it.each(['InvalidCredentials', 'MismatchSenderId'])(
    'you get one email when Google or Apple refuse your app: %s',
    async (code) => {
      const phones = [await newPhone(), await newPhone()];
      for (const { pushToken } of phones) expo.refuseLater.set(pushToken, code);
      await tell(phones);
      await api.runJobs();
      expect(api.subjectsTo(OPS)).toEqual(['[test] Test Shop: Pushes to phones are refused']);
      expect(api.emails.at(-1)?.text).toContain(code);
      expect(await isRegistered(phones[0] as Phone)).toBe(true);
    },
  );

  it('the log has only the code, because the text of Expo has the push token in it', async () => {
    const phone = await newPhone();
    expo.refuseNow.set(phone.pushToken, 'MessageTooBig');
    await tell(phone);
    await api.runJobs();
    expect(logged.filter((line) => line.includes('MessageTooBig'))).toHaveLength(1);
    expect(api.emails).toEqual([]);
    expect(await isRegistered(phone)).toBe(true);
  });
});
