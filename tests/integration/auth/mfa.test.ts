import { generateSync } from 'otplib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApi, PASSWORD, type TestApi } from '../../support/api.js';

const NEW_PASSWORD = 'seven paper boats at noon';
let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(() => api.stop());
beforeEach(() => api.resetLimits());

const code = (response: { body: unknown }) => (response.body as { code: string }).code;
const data = <T>(response: { body: unknown }) => (response.body as { data: T }).data;
const login = async (email: string, password = PASSWORD) =>
  data<{ status: string; challenge: string }>(
    await api.call('post', '/auth/login', { email, password, client: 'mobile' }).expect(200),
  );
const enter = (challenge: string, input: string) =>
  api.call('post', '/auth/login/code', { challenge, code: input, client: 'mobile' });

describe('setting up two-step sign-in [ISO 8.5]', () => {
  it('needs the password and a first code, then signs out the other devices', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    const tablet = await api.phone(ana);
    expect((await phone('post', '/me/mfa/setup', { password: 'wrong' })).body).toMatchObject({
      errors: [{ field: 'password' }],
    });
    const { secret, uri } = data<{ secret: string; uri: string }>(
      await phone('post', '/me/mfa/setup', { password: PASSWORD }).expect(200),
    );
    expect(uri).toBe(
      `otpauth://totp/Test%20Shop%20(test):${encodeURIComponent(ana.email)}?secret=${secret}&issuer=Test%20Shop%20(test)`,
    );
    expect((await login(ana.email)).status, 'not on yet').toBe('signed-in');

    expect(code(await phone('post', '/me/mfa/confirm', { code: '000000' }))).toBe('CODE_NOT_VALID');
    const confirm = phone('post', '/me/mfa/confirm', { code: generateSync({ secret }) });
    const { recoveryCodes } = data<{ recoveryCodes: string[] }>(await confirm.expect(200));
    expect(new Set(recoveryCodes).size).toBe(10);
    for (const item of recoveryCodes) expect(item).toMatch(/^([a-hjkmnp-z2-9]{4}-){3}[a-hjkmnp-z2-9]{4}$/);

    expect(code(await tablet('get', '/me'))).toBe('SESSION_ENDED');
    expect((await phone('get', '/me')).body).toMatchObject({
      data: { mfa: { enabled: true, setupNeeded: false, recoveryCodesLeft: 10 } },
    });
    expect((await login(ana.email)).status).toBe('code-needed');
    expect(code(await phone('post', '/me/mfa/setup', { password: PASSWORD }))).toBe('MFA_ALREADY_ON');
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toContain('Two-step sign-in for Test Shop: turned on');

    const [rows] = await api.app.admin.query('SELECT * FROM users, recovery_codes WHERE userId = users.id');
    const stored = JSON.stringify([rows, await api.app.history()]);
    expect(stored).not.toContain(secret);
    for (const item of recoveryCodes) expect(stored).not.toContain(item);
  });

  it('is all that someone can do whose role needs it [ISO 8.2]', async () => {
    const admin = await api.person({ roles: ['admin'] });
    const phone = await api.phone(admin);
    expect((await phone('get', '/me')).body).toMatchObject({ data: { permissions: [], mfa: { setupNeeded: true } } });
    for (const path of ['/users', '/roles', '/audit-logs', '/me/sessions']) {
      expect(code(await phone('get', path)), path).toBe('MFA_SETUP_REQUIRED');
    }
    const { secret } = data<{ secret: string }>(await phone('post', '/me/mfa/setup', { password: PASSWORD }));
    await phone('post', '/me/mfa/confirm', { code: generateSync({ secret }) }).expect(200);
    expect((await phone('get', '/users')).status).toBe(200);
  });

  it('is needed for roles that say so, for strong permissions, and for everyone when the project wants that', async () => {
    const setupNeeded = async (on: TestApi, options: Parameters<TestApi['person']>[0]) =>
      data<{ mfa: { setupNeeded: boolean } }>(await (await on.phone(await on.person(options)))('get', '/me')).mfa
        .setupNeeded;
    expect(await setupNeeded(api, {})).toBe(false);
    expect(await setupNeeded(api, { can: ['users.read'] })).toBe(false);
    expect(await setupNeeded(api, { can: ['audit.export'] })).toBe(true);
    const strict = await createTestApi({ MFA_REQUIRED: 'all', PASSWORD_MIN_LENGTH: '8' });
    try {
      expect(await setupNeeded(strict, {})).toBe(true);
    } finally {
      await strict.stop();
    }
  });

  it('ends a session that was opened with only the password, even one that was missed', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    await api.app.admin.query('UPDATE users SET mfaEnabledAt = NOW(3) WHERE id = ?', [ana.id]);
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
  });
});

describe('signing in with a code [ISO 8.5]', () => {
  it('works with the code of now, once', async () => {
    const ana = await api.person({ mfa: true });
    const first = await login(ana.email);
    expect(Object.keys(first).sort()).toEqual(['challenge', 'status']);
    const now = await ana.code();
    expect((await enter(first.challenge, ` ${now.slice(0, 3)} ${now.slice(3)} `)).status).toBe(200);
    const second = await login(ana.email);
    expect(code(await enter(second.challenge, now))).toBe('CODE_NOT_VALID');
    expect(await api.app.history({ action: 'mfa.failed', entityId: ana.id })).toHaveLength(1);
  });

  it('accepts a clock that is 30 seconds off, but not more', async () => {
    const ana = await api.person({ mfa: true });
    const at = (seconds: number) =>
      generateSync({ secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', epoch: Math.floor(Date.now() / 1000) + seconds });
    const { challenge } = await login(ana.email);
    expect((await enter(challenge, at(-90))).status).toBe(400);
    expect((await enter(challenge, at(90))).status).toBe(400);
    expect((await enter(challenge, at(-30))).status).toBe(200);
  });

  it('works with each recovery code once, and tells the owner', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    const { secret } = data<{ secret: string }>(await phone('post', '/me/mfa/setup', { password: PASSWORD }));
    const { recoveryCodes } = data<{ recoveryCodes: [string, string] }>(
      await phone('post', '/me/mfa/confirm', { code: generateSync({ secret }) }).expect(200),
    );
    const [first, second] = recoveryCodes;
    const typed = first.toUpperCase().replaceAll('-', ' ');
    expect((await enter((await login(ana.email)).challenge, typed)).status).toBe(200);
    expect(code(await enter((await login(ana.email)).challenge, first))).toBe('CODE_NOT_VALID');
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toContain('Two-step sign-in for Test Shop: used with a recovery code');

    const body = { code: await ana.code() };
    const renewed = data<{ recoveryCodes: string[] }>(await phone('post', '/me/mfa/recovery-codes', body).expect(200));
    expect(renewed.recoveryCodes).toHaveLength(10);
    expect(code(await enter((await login(ana.email)).challenge, second))).toBe('CODE_NOT_VALID');
  });

  it('does not accept a made-up, changed, old or cancelled challenge', async () => {
    const ana = await api.person({ mfa: true });
    const bo = await api.person({ mfa: true });
    const { challenge } = await login(ana.email);
    const [, expires, proof] = challenge.split('.');
    const later = String(Number(expires) + 60_000);
    for (const forged of ['x', `${ana.id}.${later}.${proof}`, `${bo.id}.${expires}.${proof}`, `${challenge}.x`]) {
      expect(code(await enter(forged, await ana.code())), forged).toBe('LOGIN_EXPIRED');
    }
    await api.call('post', '/auth/forgot-password', { email: ana.email });
    const token = await api.linkTo(ana.email);
    await api.call('post', '/auth/reset-password', { token, password: NEW_PASSWORD }).expect(200);
    expect(code(await enter(challenge, await ana.code()))).toBe('LOGIN_EXPIRED');
    expect((await login(ana.email, NEW_PASSWORD)).status, 'a new password does not turn it off').toBe('code-needed');
  });

  it('stops after 5 wrong codes and warns the owner, whose password is known to someone', async () => {
    const ana = await api.person({ mfa: true });
    const { challenge } = await login(ana.email);
    const tries = await Promise.all(Array.from({ length: 9 }, () => enter(challenge, '000000')));
    expect(tries.filter((response) => response.status === 400)).toHaveLength(5);
    expect(tries.filter((response) => response.status === 429)).toHaveLength(4);
    expect((await enter(challenge, await ana.code())).status).toBe(429);
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toEqual(['Someone may know your Test Shop password']);

    // The owner chooses a new password and gets in again at once.
    await api.call('post', '/auth/forgot-password', { email: ana.email });
    const token = await api.linkTo(ana.email);
    await api.call('post', '/auth/reset-password', { token, password: NEW_PASSWORD }).expect(200);
    const again = await login(ana.email, NEW_PASSWORD);
    expect((await enter(again.challenge, await ana.code())).status).toBe(200);
  });

  it('stops after 60 wrong codes in a week, also with a new password in between [ISO 8.5]', async () => {
    const ana = await api.person({ mfa: true });
    const { redis } = api.container;
    const counted = `limit:mfa-week:${ana.id}`;
    await redis.set(counted, 58, 'PX', 60_000);
    expect((await enter((await login(ana.email)).challenge, await ana.code())).status).toBe(200);
    expect(await redis.get(counted), 'the right code does not count').toBe('58');
    for (let i = 0; i < 2; i += 1) await enter((await login(ana.email)).challenge, '000000').expect(400);

    await api.call('post', '/auth/forgot-password', { email: ana.email });
    const token = await api.linkTo(ana.email);
    await api.call('post', '/auth/reset-password', { token, password: NEW_PASSWORD }).expect(200);
    const { challenge } = await login(ana.email, NEW_PASSWORD);
    expect((await enter(challenge, await ana.code())).status).toBe(429);

    // An admin who made sure that it is really them can help.
    const desk = await api.phone(await api.person({ roles: ['admin'], mfa: true }));
    await desk('delete', `/users/${ana.id}/mfa`).expect(200);
    expect(await redis.get(counted)).toBeNull();
  });
});

describe('entering a code again [ISO 8.2]', () => {
  it('is needed for sensitive actions when the last code is more than 5 minutes old', async () => {
    const admin = await api.person({ roles: ['admin'], mfa: true });
    const phone = await api.phone(admin);
    const role = { name: 'Cashier', description: 'Sells things', requiresMfa: false, permissions: [] };
    expect((await phone('post', '/roles', role)).status).toBe(201);
    await api.app.admin.query('UPDATE sessions SET mfaAt = mfaAt - INTERVAL 301 SECOND WHERE userId = ?', [admin.id]);
    const refused = await phone('post', '/roles', { ...role, name: 'Other' });
    expect([refused.status, code(refused)]).toEqual([403, 'MFA_REQUIRED']);
    expect((await phone('get', '/roles')).status, 'reading is fine').toBe(200);
    await phone('post', '/me/mfa/check', { code: await admin.code() }).expect(200);
    expect((await phone('post', '/roles', { ...role, name: 'Other' })).status).toBe(201);
  });
});

describe('turning it off', () => {
  it('needs the password and a code', async () => {
    const ana = await api.person({ mfa: true });
    const phone = await api.phone(ana);
    const off = (password: string, input: string) => phone('post', '/me/mfa/disable', { password, code: input });
    expect((await off('wrong', await ana.code())).status).toBe(400);
    expect(code(await off(PASSWORD, '000000'))).toBe('CODE_NOT_VALID');
    expect((await off(PASSWORD, await ana.code())).status).toBe(200);
    expect((await login(ana.email)).status).toBe('signed-in');
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toContain('Two-step sign-in for Test Shop: turned off');
  });

  it('can be done by an admin for someone who lost the phone, and signs that person out', async () => {
    const admin = await api.person({ roles: ['admin'], mfa: true });
    const ana = await api.person({ mfa: true });
    const desk = await api.phone(admin);
    const phone = await api.phone(ana);
    await desk('delete', `/users/${ana.id}/mfa`).expect(200);
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect((await login(ana.email)).status).toBe('signed-in');
    const own = await desk('delete', `/users/${admin.id}/mfa`);
    expect([own.status, code(own)]).toEqual([403, 'OWN_ACCOUNT']);
    expect(await api.app.history({ action: 'mfa.disabled', entityId: ana.id })).toMatchObject([{ actorId: admin.id }]);
  });
});
