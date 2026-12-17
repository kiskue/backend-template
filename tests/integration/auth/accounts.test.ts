import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OneTimeLink } from '../../../src/modules/auth/one-time.entity.js';
import { User } from '../../../src/modules/users/user.entity.js';
import { createTestApi, PASSWORD, type TestApi } from '../../support/api.js';
import { whileItWaits } from '../../support/locks.js';

const NEW_PASSWORD = 'seven paper boats at noon';
let api: TestApi;
beforeAll(async () => {
  api = await createTestApi({ SIGNUP_MODE: 'open' });
});
afterAll(() => api.stop());
beforeEach(() => api.resetLimits());

const code = (response: { body: unknown }) => (response.body as { code: string }).code;
const userOf = (email: string) => api.container.db.getRepository(User).findOneBy({ email });
const login = (email: string, password: string) =>
  api.call('post', '/auth/login', { email, password, client: 'mobile' });
const makeOld = (email: string, interval: string) =>
  api.app.admin.query(`UPDATE one_time_links SET expiresAt = expiresAt - INTERVAL ${interval} WHERE email = ?`, [
    email,
  ]);

describe('open sign-up [ISO 5.16]', () => {
  const complete = (token: string, password = PASSWORD, name = 'Niño Peña') =>
    api.call('post', '/auth/sign-up/complete', { token, name, password, client: 'mobile' });

  it('creates the account only after the email address is confirmed', async () => {
    await api.call('post', '/auth/sign-up', { email: ' Nino@Shop.test ' }).expect(202);
    const token = await api.linkTo('nino@shop.test');
    expect(api.subjectsTo('nino@shop.test')).toEqual(['Confirm your email for Test Shop']);
    expect(await userOf('nino@shop.test')).toBeNull();

    const weak = await complete(token, 'nino nino nino nino');
    expect(weak.body).toMatchObject({ code: 'VALIDATION_FAILED', errors: [{ field: 'password' }] });
    const done = await complete(token);
    expect(done.status).toBe(201);
    expect(await userOf('nino@shop.test')).toMatchObject({ name: 'Niño Peña', status: 'active' });

    const again = await complete(token);
    expect([again.status, code(again)]).toEqual([400, 'LINK_NOT_VALID']);
    const me = await api
      .call('get', '/me')
      .set('Authorization', `Bearer ${(done.body as { data: { accessToken: string } }).data.accessToken}`);
    expect(me.body).toMatchObject({ data: { email: 'nino@shop.test', roles: ['user'], permissions: [] } });
  });

  it('answers the same when the account exists, and tells only its owner', async () => {
    const ana = await api.person();
    const off = await api.person({ status: 'disabled' });
    const invited = await api.person({ status: 'invited' });
    const answers = new Set<string>();
    for (const email of [ana.email, off.email, invited.email, 'stranger@shop.test']) {
      const response = await api.call('post', '/auth/sign-up', { email });
      answers.add(JSON.stringify([response.status, response.body]));
    }
    expect([...answers]).toHaveLength(1);
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toEqual(['You already have a Test Shop account']);
    expect(api.subjectsTo(invited.email)).toEqual(['You are invited to Test Shop']);
    expect(api.subjectsTo(off.email)).toEqual([]);
  });

  it('gives up on a link after 24 hours, and never uses it for something else', async () => {
    await api.call('post', '/auth/sign-up', { email: 'late@shop.test' }).expect(202);
    const token = await api.linkTo('late@shop.test');
    const reset = await api.call('post', '/auth/reset-password', { token, password: NEW_PASSWORD });
    expect(code(reset)).toBe('LINK_NOT_VALID');
    await makeOld('late@shop.test', '23 HOUR');
    expect((await complete(token, 'short')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    await makeOld('late@shop.test', '61 MINUTE');
    expect(code(await complete(token))).toBe('LINK_NOT_VALID');
    await api.container.links.removeOld();
    expect(await api.container.db.getRepository(OneTimeLink).countBy({ email: 'late@shop.test' })).toBe(0);
  });

  it('refuses names that hide something, and unknown fields', async () => {
    await api.call('post', '/auth/sign-up', { email: 'eve@shop.test' }).expect(202);
    const token = await api.linkTo('eve@shop.test');
    for (const name of ['', '   ', 'a\nBcc: x', 'evil\u202egnp.exe', 'x'.repeat(101)]) {
      expect((await complete(token, PASSWORD, name)).body, JSON.stringify(name)).toMatchObject({
        errors: [{ field: 'name' }],
      });
    }
    const body = { token, name: 'Eve', password: PASSWORD, roles: ['admin'], status: 'active' };
    expect((await api.call('post', '/auth/sign-up/complete', body)).body).toMatchObject({
      errors: [
        { field: 'roles', message: 'This field is not allowed' },
        { field: 'status', message: 'This field is not allowed' },
      ],
    });
  });

  it('sends at most 3 emails per hour to one address, and 30 for one sender', async () => {
    const ask = (email: string) => api.call('post', '/auth/sign-up', { email }).then((response) => response.status);
    expect([await ask('a@x.test'), await ask('a@x.test'), await ask('A@x.test'), await ask('a@x.test')]).toEqual([
      202, 202, 202, 429,
    ]);
    const more = await Promise.all(Array.from({ length: 30 }, (_, index) => ask(`b${index}@x.test`)));
    expect(more.filter((status) => status === 429)).toHaveLength(4);
  });
});

describe('invitations', () => {
  it('let someone choose a password within 7 days, once', async () => {
    const invited = await api.person({ status: 'invited' });
    expect((await login(invited.email, PASSWORD)).status).toBe(401);
    // Forgetting a password that was never chosen sends the invitation again.
    await api.call('post', '/auth/forgot-password', { email: invited.email }).expect(202);
    const token = await api.linkTo(invited.email);
    await makeOld(invited.email, '6 DAY');
    const accept = () =>
      api.call('post', '/auth/invitation/accept', { token, password: NEW_PASSWORD, client: 'mobile' });
    const both = await Promise.all([accept(), accept()]);
    expect(both.map((response) => response.status).sort()).toEqual([200, 400]);
    expect((await login(invited.email, NEW_PASSWORD)).status).toBe(200);
    expect(code(await accept())).toBe('LINK_NOT_VALID');
  });

  it('are the only way in when open sign-up is off', async () => {
    const closed = await createTestApi();
    try {
      const response = await closed.call('post', '/auth/sign-up', { email: 'x@shop.test' });
      expect([response.status, code(response)]).toEqual([403, 'SIGNUP_CLOSED']);
    } finally {
      await closed.stop();
    }
  });
});

it('every link in an email leads to a page that exists, also for a project without a website', async () => {
  const mobile = await createTestApi({ SIGNUP_MODE: 'open', WEB_URL: 'http://localhost:4000' });
  try {
    const { email: known } = await mobile.person();
    const { email: invited } = await mobile.person({ status: 'invited' });
    await mobile.call('post', '/auth/sign-up', { email: 'new@shop.test' }).expect(202);
    for (const email of [known, invited]) await mobile.call('post', '/auth/forgot-password', { email }).expect(202);
    await mobile.runJobs();
    const pages = mobile.emails.map(({ text }) => /http:\/\/localhost:4000(\S+)#token=/.exec(text)?.[1] ?? 'no link');
    expect(pages.sort()).toEqual(['/invitation', '/reset-password', '/sign-up']);
    for (const page of pages) await request(mobile.http).get(page).expect(200).expect('Content-Type', /html/);
  } finally {
    await mobile.stop();
  }
});

describe('an admin made on the command line [ISO 8.2]', () => {
  const tokenIn = (link: string) => link.split('#token=')[1] ?? '';
  const me = async (email: string, password: string) => {
    const { data } = (await login(email, password).expect(200)).body as { data: { accessToken?: string } };
    expect(data.accessToken, 'signed in without a code').toBeDefined();
    const answer = await api.call('get', '/me').set('Authorization', `Bearer ${data.accessToken ?? ''}`);
    return (answer.body as { data: object }).data;
  };

  it('chooses a password with the link, and then has to set up two-step sign-in', async () => {
    const token = tokenIn(await api.container.users.makeAdmin('boss@shop.test', 'The Boss'));
    const body = { token, password: PASSWORD, client: 'mobile' };
    await api.call('post', '/auth/invitation/accept', body).expect(200);
    expect(await me('boss@shop.test', PASSWORD)).toMatchObject({
      name: 'The Boss',
      roles: expect.arrayContaining(['admin', 'user']) as string[],
      permissions: [],
      mfa: { enabled: false, setupNeeded: true },
    });
  });

  it('gets back in after losing the password, the phone and the recovery codes', async () => {
    const lost = await api.person({ name: 'Lost Admin', mfa: true });
    const thief = await api.phone(lost);
    await api.app.admin.query("UPDATE users SET status = 'disabled' WHERE id = ?", [lost.id]);
    const token = tokenIn(await api.container.users.makeAdmin(lost.email, 'Not Used'));
    expect(code(await thief('get', '/me'))).toBe('SESSION_ENDED');
    // Without the second step, the old password alone must not be enough.
    expect((await login(lost.email, PASSWORD)).status).toBe(401);
    await api.call('post', '/auth/reset-password', { token, password: NEW_PASSWORD }).expect(200);
    expect(await me(lost.email, NEW_PASSWORD)).toMatchObject({ name: 'Lost Admin', mfa: { setupNeeded: true } });
  });
});

describe('forgotten passwords [ISO 5.17]', () => {
  const forgot = (email: string) => api.call('post', '/auth/forgot-password', { email });
  const reset = (token: string, password = NEW_PASSWORD) =>
    api.call('post', '/auth/reset-password', { token, password });

  it('answer the same for every address, and only write to people who have an account', async () => {
    const ana = await api.person();
    const off = await api.person({ status: 'disabled' });
    const answers = [await forgot(ana.email), await forgot('nobody@shop.test'), await forgot(off.email)];
    expect(new Set(answers.map((response) => JSON.stringify([response.status, response.body]))).size).toBe(1);
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toEqual(['Reset your Test Shop password']);
    expect([...api.subjectsTo('nobody@shop.test'), ...api.subjectsTo(off.email)]).toEqual([]);
    expect(await api.app.history({ action: 'password.link-sent', entityId: ana.id })).toMatchObject([
      { actorType: 'job', details: { why: 'reset-password' } },
    ]);
    expect(await api.app.history({ action: 'password.link-sent', entityId: off.id })).toEqual([]);
  });

  it('are replaced with the link, which signs out every device and cancels other links', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    await forgot(ana.email);
    const first = await api.linkTo(ana.email);
    await forgot(ana.email);
    const second = await api.linkTo(ana.email);
    expect((await reset(second)).status).toBe(200);
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect(code(await reset(first))).toBe('LINK_NOT_VALID');
    expect([(await login(ana.email, PASSWORD)).status, (await login(ana.email, NEW_PASSWORD)).status]).toEqual([
      401, 200,
    ]);
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toContain('Your Test Shop password was changed');
    expect(await api.app.history({ action: 'password.changed', entityId: ana.id })).toMatchObject([
      { actorId: ana.id, details: { proof: 'link in an email' } },
    ]);
  });

  it('can be replaced only within 30 minutes', async () => {
    const ana = await api.person();
    await forgot(ana.email);
    const token = await api.linkTo(ana.email);
    await makeOld(ana.email, '31 MINUTE');
    expect(code(await reset(token))).toBe('LINK_NOT_VALID');
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
  });

  it('do not leave someone locked out after too many wrong attempts', async () => {
    const ana = await api.person();
    for (let i = 0; i < 6; i += 1) await login(ana.email, 'wrong password, wrong');
    expect((await login(ana.email, PASSWORD)).status).toBe(429);
    await forgot(ana.email);
    await reset(await api.linkTo(ana.email)).expect(200);
    expect((await login(ana.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('keep their links secret: only a hash is stored, and nothing about them is logged', async () => {
    const ana = await api.person();
    await forgot(ana.email);
    const token = await api.linkTo(ana.email);
    const [rows] = await api.app.admin.query('SELECT * FROM one_time_links');
    expect(JSON.stringify([rows, await api.app.history()])).not.toContain(token);
  });

  it('cannot be tried out: 30 wrong links per address in 15 minutes', async () => {
    const statuses = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await reset(`${'x'.repeat(40)}${i}`)).status);
    expect(statuses.filter((status) => status === 400)).toHaveLength(30);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe('changing a password', () => {
  it('needs the current one, and keeps only this device signed in', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    const tablet = await api.phone(ana);
    const change = (currentPassword: string, password: string) =>
      phone('post', '/me/password', { currentPassword, password });
    expect((await change('wrong password, wrong', NEW_PASSWORD)).body).toMatchObject({
      errors: [{ field: 'currentPassword' }],
    });
    expect((await change(PASSWORD, PASSWORD)).body).toMatchObject({ errors: [{ field: 'password' }] });
    expect((await change(PASSWORD, 'too short')).body).toMatchObject({ errors: [{ field: 'password' }] });
    await change(PASSWORD, NEW_PASSWORD).expect(200);
    expect([(await phone('get', '/me')).status, (await tablet('get', '/me')).status]).toEqual([200, 401]);
    expect((await login(ana.email, NEW_PASSWORD)).status).toBe(200);
    const [entry] = await api.app.history({ action: 'update', entity: 'users', entityId: ana.id });
    expect(entry?.changes).toEqual({ passwordHash: { old: '[secret]', new: '[secret]' } });
  });

  it('cancels a link that is still in a mailbox', async () => {
    const ana = await api.person();
    await api.call('post', '/auth/forgot-password', { email: ana.email });
    const token = await api.linkTo(ana.email);
    const phone = await api.phone(ana);
    await phone('post', '/me/password', { currentPassword: PASSWORD, password: NEW_PASSWORD }).expect(200);
    expect(code(await api.call('post', '/auth/reset-password', { token, password: PASSWORD }))).toBe('LINK_NOT_VALID');
  });

  it('stops after 5 wrong attempts, records each one and warns the owner', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    const attempt = () => phone('post', '/me/password', { currentPassword: 'nope', password: NEW_PASSWORD });
    for (let i = 0; i < 5; i += 1) expect((await attempt()).status).toBe(400);
    for (let i = 0; i < 3; i += 1) expect((await attempt()).status).toBe(429);
    expect(await api.app.history({ action: 'password.refused', entityId: ana.id })).toHaveLength(5);
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toEqual(['Someone may be using your Test Shop account']);
  });

  it('does nothing for a thief who is signed out at this very moment', async () => {
    const ana = await api.person();
    const thief = await api.phone(ana);
    const { admin } = api.app;
    const signOut = () => admin.query('UPDATE sessions SET endedAt = NOW(3) WHERE userId = ?', [ana.id]);
    const change = { currentPassword: PASSWORD, password: NEW_PASSWORD };
    for (const [path, body] of [
      ['/me/password', change],
      ['/me/erase', { password: PASSWORD }],
      ['/me/mfa/setup', { password: PASSWORD }],
    ] as const) {
      await admin.query('UPDATE sessions SET endedAt = NULL WHERE userId = ?', [ana.id]);
      const late = await whileItWaits(admin, 'users', ana.id, () => thief('post', path, body), signOut);
      expect([late.status, code(late)], path).toEqual([401, 'SESSION_ENDED']);
    }
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
  });
});
