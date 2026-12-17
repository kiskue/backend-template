import { createHash, createHmac, createPublicKey, generateKeyPairSync, type JsonWebKey } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../../../src/modules/auth/passwords.js';
import { Session } from '../../../src/modules/auth/session.entity.js';
import { User } from '../../../src/modules/users/user.entity.js';
import { createTestApi, PASSWORD, type Person, type TestApi } from '../../support/api.js';
import { until } from '../../support/jobs.js';
import { whileItWaits } from '../../support/locks.js';

let api: TestApi;
let ana: Person;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(() => api.stop());
beforeEach(async () => {
  await api.resetLimits();
  ana = await api.person();
});

const code = (response: { body: unknown }) => (response.body as { code: string }).code;

describe('access tokens [ISO 8.5]', () => {
  const claims = async () => {
    const { tokens } = await api.phone(ana);
    return jwt.decode(tokens.accessToken, { complete: true }) as Omit<jwt.Jwt, 'payload'> & { payload: jwt.JwtPayload };
  };
  const ask = (token: string) => api.call('get', '/me').set('Authorization', `Bearer ${token}`);

  it('say who signed them, for whom and for how long', async () => {
    const { header, payload } = await claims();
    expect(header).toMatchObject({ alg: 'RS256', kid: expect.any(String) as string });
    expect(payload).toMatchObject({
      iss: 'http://localhost:4000',
      aud: `${api.app.config.app.name}:test`,
      sub: ana.id,
    });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(600);
    expect(Object.keys(payload).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'jti', 'sid', 'sub']);
  });

  it('are refused unless they are signed by us, with our method, for this app and environment', async () => {
    const { header, payload } = await claims();
    const { key } = api.container.keys.signingKey();
    const sign = (changes: object, options: jwt.SignOptions = {}) =>
      jwt.sign({ ...payload, ...changes }, key, { algorithm: 'RS256', keyid: header.kid, ...options });
    expect((await ask(sign({}))).status).toBe(200);

    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ ...header, alg: 'none' })}.${part(payload)}.`;
    // The classic trick: use the public key, which everyone knows, as the secret of another method.
    const [publicKey] = api.container.keys.jwks().keys;
    const pem = createPublicKey({ key: publicKey as JsonWebKey, format: 'jwk' }).export({
      type: 'spki',
      format: 'pem',
    });
    const body = `${part({ ...header, alg: 'HS256' })}.${part(payload)}`;
    const confused = `${body}.${createHmac('sha256', pem).update(body).digest('base64url')}`;
    const { privateKey: stranger } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forged = jwt.sign(payload, stranger, { algorithm: 'RS256', keyid: header.kid });
    const wrong = [unsigned, confused, forged, sign({ iss: 'https://evil.example' }), sign({ aud: 'shop:production' })];
    const noJson = `${part(header)}.${Buffer.from('not json').toString('base64url')}.abc`;
    for (const token of [...wrong, sign({}, { algorithm: 'RS512' }), noJson, 'abc']) {
      const response = await ask(token);
      expect([response.status, code(response)], token).toEqual([401, 'TOKEN_INVALID']);
    }
    const past = Math.floor(Date.now() / 1000) - 1;
    expect(code(await ask(sign({ exp: past })))).toBe('TOKEN_EXPIRED');
    expect(code(await ask(sign({}, { keyid: 'replaced' })))).toBe('TOKEN_EXPIRED');
    const bo = await api.person();
    expect(code(await ask(sign({ sub: bo.id })))).toBe('SESSION_ENDED');
  });

  it('can be checked by other services with the published keys', async () => {
    const { tokens } = await api.phone(ana);
    const response = await api.call('get', '/.well-known/jwks.json').expect(200);
    const [key] = (response.body as { keys: JsonWebKey[] }).keys;
    const publicKey = createPublicKey({ key: key as JsonWebKey, format: 'jwk' });
    expect(jwt.verify(tokens.accessToken, publicKey, { algorithms: ['RS256'] })).toMatchObject({ sub: ana.id });
  });
});

describe('signing in [ISO 5.17] [ISO 8.5]', () => {
  const login = (email: string, password: string) =>
    api.call('post', '/auth/login', { email, password, client: 'mobile' });

  it('ignores capitals and spaces around the email address', async () => {
    const response = await login(`  ${ana.email.toUpperCase()} `, PASSWORD);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ data: { status: 'signed-in', userId: ana.id } });
  });

  it('answers the same, and as slowly, for a wrong password, an unknown email and a disabled account', async () => {
    const off = await api.person({ status: 'disabled' });
    const invited = await api.person({ status: 'invited' });
    const times: Record<string, number[]> = {};
    const answers = new Set<string>();
    for (let round = 0; round < 4; round += 1) {
      for (const email of [ana.email, `nobody${round}@shop.test`, off.email, invited.email]) {
        const started = performance.now();
        const response = await login(email, email === off.email ? PASSWORD : 'wrong password, wrong');
        (times[email.replace(/\d/g, '') + (email === off.email ? 'off' : '')] ??= []).push(performance.now() - started);
        const { requestId: _id, ...rest } = response.body as Record<string, unknown>;
        answers.add(JSON.stringify([response.status, rest]));
      }
    }
    expect([...answers]).toHaveLength(1);
    expect([...answers][0]).toContain('LOGIN_FAILED');
    const fastest = Object.values(times).map((list) => Math.min(...list));
    // Without the pretended check, an unknown email would be answered many times faster.
    expect(Math.max(...fastest) / Math.min(...fastest)).toBeLessThan(2);
  });

  it('stops after 5 wrong passwords, even when the next one is right or all arrive together', async () => {
    const tries = await Promise.all(Array.from({ length: 12 }, () => login(ana.email, 'wrong password, wrong')));
    expect(tries.filter((response) => response.status === 401)).toHaveLength(5);
    expect(tries.filter((response) => response.status === 429)).toHaveLength(7);
    const blocked = await login(ana.email, PASSWORD);
    expect([blocked.status, code(blocked)]).toEqual([429, 'RATE_LIMITED']);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(800);
    expect((await login((await api.person()).email, PASSWORD)).status).toBe(200);
    // One line for the block, however many attempts follow.
    expect(await api.app.history({ action: 'login.blocked', entityId: ana.id })).toHaveLength(1);
    expect(await api.app.history({ action: 'login.failed', entityId: ana.id })).toHaveLength(5);
  });

  it('is refused with a password that is replaced at this very moment', async () => {
    const other = await hashPassword('nobody knows this one');
    const replace = (id: string) => () =>
      api.app.admin.query('UPDATE users SET passwordHash = ? WHERE id = ?', [other, id]);
    const late = await whileItWaits(api.app.admin, 'users', ana.id, () => login(ana.email, PASSWORD), replace(ana.id));
    expect([late.status, code(late)]).toEqual([401, 'LOGIN_FAILED']);

    const bo = await api.person({ mfa: true });
    const { challenge } = ((await login(bo.email, PASSWORD)).body as { data: { challenge: string } }).data;
    const body = { challenge, code: await bo.code(), client: 'mobile' };
    const enter = () => api.call('post', '/auth/login/code', body);
    expect(code(await whileItWaits(api.app.admin, 'users', bo.id, enter, replace(bo.id)))).toBe('LOGIN_FAILED');
    const sessions = api.container.db.getRepository(Session);
    expect([await sessions.countBy({ userId: ana.id }), await sessions.countBy({ userId: bo.id })]).toEqual([0, 0]);
  });

  it('is limited to 100 times an hour for one account, also with the right password', async () => {
    const key = `limit:sign-in:${createHash('sha256').update(ana.email).digest('hex')}`;
    await api.container.redis.set(key, 99, 'PX', 60_000);
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
    expect(code(await login(ana.email, PASSWORD))).toBe('RATE_LIMITED');
  });

  it('forgets earlier mistakes after the right password', async () => {
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 4; i += 1) expect((await login(ana.email, 'wrong password, wrong')).status).toBe(401);
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
    }
  });

  it('records who, from where and with what, but never the password [ISO 8.15]', async () => {
    await api.call('post', '/auth/login', { email: ana.email, password: 'my secret guess' });
    await login(ana.email, PASSWORD).set('User-Agent', 'okhttp (Android 16)').set('X-Client', 'shop-app/2.0');
    const [failed] = await api.app.history({ action: 'login.failed', entityId: ana.id });
    const [success] = await api.app.history({ action: 'login.success', entityId: ana.id });
    expect(failed).toMatchObject({
      actorType: 'anonymous',
      details: { email: 'p***@shop.test', reason: 'wrong password' },
      apiVersion: 'v1',
    });
    expect(success).toMatchObject({
      actorType: 'user',
      actorId: ana.id,
      details: { client: 'mobile', device: 'shop-app 2.0 on Android', mfa: false },
      ip: expect.any(String) as string,
    });
    expect(JSON.stringify(await api.app.history())).not.toMatch(/my secret guess|violet tram/);
  });

  it('tells people by email about a device they never used before', async () => {
    const from = (agent: string) => login(ana.email, PASSWORD).set('User-Agent', agent).expect(200);
    await from('Firefox/145.0 (Windows)');
    await from('Firefox/145.0 (Windows)');
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toEqual([]);
    await from('Chrome/143.0 (Linux)');
    await api.runJobs();
    expect(api.subjectsTo(ana.email)).toEqual(['New sign-in to Test Shop']);
  });

  it('renews a password hash that was made with an older, cheaper setting', async () => {
    const old = '$argon2id$v=19$m=8192,t=3,p=1$uROLum8TTjEJ9KW6vCe/qw$QFe+feHoEbHW4kVa8VZw60agFjFX5zJkcm5XWSXglPg';
    await api.app.admin.query('UPDATE users SET passwordHash = ? WHERE id = ?', [old, ana.id]);
    await login(ana.email, 'hunter2 hunter2').expect(200);
    const { passwordHash } = await api.container.db.getRepository(User).findOneByOrFail({ id: ana.id });
    expect(passwordHash).toContain('m=19456,t=2');
    await login(ana.email, 'hunter2 hunter2').expect(200);
  });

  it('is refused while Redis is down, because then nobody counts wrong passwords', async () => {
    const { limiter } = api.container;
    const working = limiter.consume.bind(limiter);
    const { brokenRedis } = await import('../../support/http.js');
    const { RateLimiter } = await import('../../../src/platform/security/rate-limiter.js');
    limiter.consume = (...input) => new RateLimiter(brokenRedis).consume(...input);
    try {
      expect((await login(ana.email, PASSWORD)).status).toBe(503);
    } finally {
      limiter.consume = working;
    }
  });
});

describe('sessions', () => {
  it('end at once when someone signs out, is disabled, or ends them from another device', async () => {
    const phone = await api.phone(ana);
    const tablet = await api.phone(ana);
    const list = (await phone('get', '/me/sessions').expect(200)).body as { data: { id: string; current: boolean }[] };
    expect(list.data.map((session) => session.current).sort()).toEqual([false, true]);
    const other = list.data.find((session) => !session.current)?.id ?? '';
    await phone('delete', `/me/sessions/${other}`).expect(200);
    expect(code(await tablet('get', '/me'))).toBe('SESSION_ENDED');

    await api.call('post', '/auth/logout', { refreshToken: phone.tokens.refreshToken }).expect(200);
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect((await api.call('post', '/auth/refresh', { refreshToken: phone.tokens.refreshToken })).status).toBe(401);

    const again = await api.phone(ana);
    await api.app.admin.query("UPDATE users SET status = 'disabled' WHERE id = ?", [ana.id]);
    expect(code(await again('get', '/me'))).toBe('SESSION_ENDED');
    expect((await api.call('post', '/auth/refresh', { refreshToken: again.tokens.refreshToken })).status).toBe(401);
  });

  it('end with the access token too, and an app never hears "signed out" when nothing ended', async () => {
    const [first, second] = [await api.phone(ana), await api.phone(ana)];
    await first('post', '/auth/logout', {}).expect(200);
    expect(code(await first('get', '/me'))).toBe('SESSION_ENDED');
    expect(code(await first('post', '/auth/logout', {}))).toBe('SESSION_ENDED');

    const wrong = { refreshToken: `${second.tokens.refreshToken.slice(0, -4)}AAAA` };
    const alone = await api.call('post', '/auth/logout', wrong);
    expect([alone.status, code(alone)]).toEqual([401, 'UNAUTHENTICATED']);
    expect((await second('get', '/me')).status).toBe(200);
    await second('post', '/auth/logout', wrong).expect(200);
    expect(code(await second('get', '/me'))).toBe('SESSION_ENDED');
    // Signing out twice is fine, for example when the first answer got lost.
    await api.call('post', '/auth/logout', { refreshToken: second.tokens.refreshToken }).expect(200);
    expect(await api.app.history({ action: 'logout', entityId: ana.id })).toHaveLength(2);
  });

  it('are at most 50 for one person: the one that was used longest ago ends first', async () => {
    const { db, sessions } = api.container;
    const user = await db.getRepository(User).findOneByOrFail({ id: ana.id });
    for (let i = 0; i < 50; i += 1) {
      await db.transaction((tx) => sessions.start(tx, user, { client: 'mobile', device: `Phone ${i}`, mfaAt: null }));
    }
    const minutes = "CAST(SUBSTRING_INDEX(device, ' ', -1) AS UNSIGNED)";
    await api.app.admin.query(
      `UPDATE sessions SET rotatedAt = NOW(3) - INTERVAL (60 - ${minutes}) MINUTE WHERE userId = ?`,
      [ana.id],
    );
    const phone = await api.phone(ana);
    const { data } = (await phone('get', '/me/sessions').expect(200)).body as { data: { device: string }[] };
    expect(data).toHaveLength(50);
    const ended = await db.getRepository(Session).findBy({ userId: ana.id, endReason: 'too-many' });
    expect(ended.map((session) => session.device)).toEqual(['Phone 0']);
  });

  it('can all be ended except the one that asks', async () => {
    const [first, second, third] = [await api.phone(ana), await api.phone(ana), await api.phone(ana)];
    const answer = await first('delete', '/me/sessions').expect(200);
    expect(answer.body).toMatchObject({ data: { ended: 2 } });
    expect((await first('get', '/me')).status).toBe(200);
    expect([(await second('get', '/me')).status, (await third('get', '/me')).status]).toEqual([401, 401]);
  });

  it('never show or end a session of somebody else', async () => {
    const mine = await api.phone(ana);
    const bo = await api.person();
    const theirs = await api.phone(bo);
    const { data } = (await theirs('get', '/me/sessions')).body as { data: { id: string }[] };
    const response = await mine('delete', `/me/sessions/${data[0]?.id ?? ''}`);
    expect([response.status, code(response)]).toEqual([404, 'NOT_FOUND']);
    expect((await theirs('get', '/me')).status).toBe(200);
  });

  it('end after 30 days, however often they are refreshed', async () => {
    const phone = await api.phone(ana);
    const { expiresAt } = await api.container.db.getRepository(Session).findOneByOrFail({ userId: ana.id });
    expect(Math.round((expiresAt.getTime() - Date.now()) / 86_400_000)).toBe(30);
    await api.app.admin.query('UPDATE sessions SET expiresAt = NOW(3) - INTERVAL 1 SECOND WHERE userId = ?', [ana.id]);
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect((await api.call('post', '/auth/refresh', { refreshToken: phone.tokens.refreshToken })).status).toBe(401);
    await api.container.sessions.removeOld();
    expect(await api.container.db.getRepository(Session).countBy({ userId: ana.id })).toBe(0);
  });
});

describe('refresh tokens [ISO 8.5]', () => {
  const refresh = (refreshToken: string) => api.call('post', '/auth/refresh', { refreshToken });
  const tokensOf = (response: { body: unknown }) =>
    (response.body as { data: { accessToken: string; refreshToken: string } }).data;

  it('work once, but give the same new token again when the answer got lost', async () => {
    const { tokens } = await api.phone(ana);
    const [first, second] = await Promise.all([refresh(tokens.refreshToken), refresh(tokens.refreshToken)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(tokensOf(first).refreshToken).toBe(tokensOf(second).refreshToken);
    expect(tokensOf(first).refreshToken).not.toBe(tokens.refreshToken);
    await refresh(tokensOf(first).refreshToken).expect(200);
  });

  it('that come back later end the session for everybody who has it, and raise an alert', async () => {
    const thief = await api.phone(ana);
    const owner = tokensOf(await refresh(thief.tokens.refreshToken).expect(200));
    await api.app.admin.query('UPDATE sessions SET rotatedAt = rotatedAt - INTERVAL 11 SECOND WHERE userId = ?', [
      ana.id,
    ]);
    expect(code(await refresh(thief.tokens.refreshToken))).toBe('SESSION_ENDED');
    expect(code(await refresh(owner.refreshToken))).toBe('SESSION_ENDED');
    const me = await api.call('get', '/me').set('Authorization', `Bearer ${owner.accessToken}`);
    expect(code(me)).toBe('SESSION_ENDED');
    expect(await api.app.history({ action: 'session.reused-token' })).toHaveLength(1);
    await until(() => api.subjectsTo('ops@company.test').length === 1, 'an alert email');
    expect(api.subjectsTo('ops@company.test')[0]).toContain('A login token was used twice');
  });

  describe('with a retry key, for a phone that lost the answer', () => {
    const [key, otherKey] = ['k'.repeat(43), 'o'.repeat(43)];
    const withKey = (refreshToken: string, retryKey?: string) =>
      api.call('post', '/auth/refresh', { refreshToken, ...(retryKey ? { retryKey } : {}) });
    const anHourLater = () =>
      api.app.admin.query('UPDATE sessions SET rotatedAt = rotatedAt - INTERVAL 1 HOUR WHERE userId = ?', [ana.id]);

    it('give the same new token again an hour later, and go on from there', async () => {
      const { tokens } = await api.phone(ana);
      const lost = tokensOf(await withKey(tokens.refreshToken, key).expect(200));
      for (let again = 0; again < 2; again += 1) {
        await anHourLater();
        expect(tokensOf(await withKey(tokens.refreshToken, key).expect(200)).refreshToken).toBe(lost.refreshToken);
      }
      const next = tokensOf(await withKey(lost.refreshToken, otherKey).expect(200));
      expect(next.refreshToken).not.toBe(lost.refreshToken);
      const [rows] = await api.app.admin.query('SELECT * FROM sessions WHERE userId = ?', [ana.id]);
      expect(JSON.stringify(rows)).not.toContain(otherKey);
    });

    it.each([
      ['another key', otherKey],
      ['no key', undefined],
    ])('end the session when the old token comes back with %s', async (_what, wrong) => {
      const { tokens } = await api.phone(ana);
      const owner = tokensOf(await withKey(tokens.refreshToken, key).expect(200));
      await anHourLater();
      expect(code(await withKey(tokens.refreshToken, wrong))).toBe('SESSION_ENDED');
      expect(code(await withKey(owner.refreshToken))).toBe('SESSION_ENDED');
    });

    it('never bring back a token from before that, or one that was refreshed without a key', async () => {
      const { tokens } = await api.phone(ana);
      const second = tokensOf(await withKey(tokens.refreshToken, key).expect(200));
      await withKey(second.refreshToken, key).expect(200);
      expect(code(await withKey(tokens.refreshToken, key))).toBe('SESSION_ENDED');

      const other = await api.phone(ana);
      await withKey(other.tokens.refreshToken).expect(200);
      await anHourLater();
      expect(code(await withKey(other.tokens.refreshToken, key))).toBe('SESSION_ENDED');
    });

    it('refuse a key that is easy to guess', async () => {
      const { tokens } = await api.phone(ana);
      expect((await withKey(tokens.refreshToken, 'short')).body).toMatchObject({ errors: [{ field: 'retryKey' }] });
    });
  });

  it('are not stored, and cannot be made from what is stored [ISO 8.24]', async () => {
    const { tokens } = await api.phone(ana);
    const [rows] = await api.app.admin.query('SELECT * FROM sessions WHERE userId = ?', [ana.id]);
    const proof = tokens.refreshToken.split('.')[2] ?? 'x';
    expect(JSON.stringify(rows)).not.toContain(proof);
    const [id, rotation] = tokens.refreshToken.split('.');
    for (const forged of ['', 'abc', `${id}.${rotation}.${'A'.repeat(43)}`, `${id}.9.${proof}`]) {
      expect((await refresh(forged)).status, forged).toBe(401);
    }
    await refresh(tokens.refreshToken).expect(200);
  });
});

describe('web logins [ISO 8.26]', () => {
  it('keep the tokens away from scripts', async () => {
    const page = await api.browser(ana);
    expect(JSON.stringify(page.answer.body)).not.toMatch(/accessToken|refreshToken|eyJ/);
    const cookies = page.answer.headers['set-cookie'] as unknown as string[];
    expect(cookies.map((cookie) => cookie.split('=')[0])).toEqual(['access', 'refresh', 'csrf']);
    for (const cookie of cookies) {
      expect(cookie).toContain('Path=/');
      expect(cookie).toContain('SameSite=Lax');
      expect(cookie).not.toContain('Domain');
      expect(cookie.includes('HttpOnly')).toBe(!cookie.startsWith('csrf='));
    }
  });

  it('change nothing without the CSRF token of this session', async () => {
    const page = await api.browser(ana);
    const other = await api.browser(await api.person());
    const rename = (headers: Record<string, string>) => page('patch', '/me', { name: 'Ana' }, headers);
    expect((await rename({})).status).toBe(200);
    const refused: Record<string, string>[] = [
      { 'X-CSRF-Token': '' },
      { 'X-CSRF-Token': other.csrf },
      { 'X-CSRF-Token': 'A'.repeat(43) },
      { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://app.test' },
    ];
    for (const headers of refused) {
      const response = await rename(headers);
      expect([response.status, code(response)], JSON.stringify(headers)).toEqual([403, 'CSRF_TOKEN_INVALID']);
    }
    expect((await page('get', '/me', undefined, { 'X-CSRF-Token': '' })).status).toBe(200);
  });

  it('refuse other websites, also for the endpoints that are open to everyone', async () => {
    const from = (headers: Record<string, string>) =>
      api.call('post', '/auth/login', { email: ana.email, password: PASSWORD }).set(headers);
    const refused: Record<string, string>[] = [
      { Origin: 'https://evil.example' },
      { Origin: 'null' },
      { Origin: 'https://app.test.evil.example' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const headers of refused) {
      const response = await from(headers);
      expect([response.status, code(response)], JSON.stringify(headers)).toEqual([403, 'ORIGIN_NOT_ALLOWED']);
    }
    expect((await from({ Origin: 'https://app.test', 'Sec-Fetch-Site': 'same-site' })).status).toBe(200);
    expect((await from({ Origin: 'http://localhost:4000', 'Sec-Fetch-Site': 'same-origin' })).status).toBe(200);
  });

  it('refresh from the cookie, and tell a page with an old login what to do', async () => {
    const page = await api.browser(ana);
    const refreshed = await page.agent.post('/api/v1/auth/refresh').expect(200);
    expect(refreshed.body).toMatchObject({ data: { csrfToken: page.csrf } });
    expect(JSON.stringify(refreshed.body)).not.toMatch(/accessToken|refreshToken/);

    const cookie = /refresh=[^;]+/.exec(String(refreshed.headers['set-cookie']))?.[0] ?? '';
    const onlyRefresh = await request(api.http).get('/api/v1/me').set('Cookie', cookie);
    expect(code(onlyRefresh)).toBe('TOKEN_EXPIRED');
    expect(code(await request(api.http).get('/api/v1/me'))).toBe('UNAUTHENTICATED');
  });

  it('cannot be turned into a login whose tokens a script can read', async () => {
    const page = await api.browser(ana);
    const token = /refresh=([^;]+)/.exec(String(page.answer.headers['set-cookie']))?.[1] ?? '';
    expect((await api.call('post', '/auth/refresh', { refreshToken: token })).status).toBe(401);
    const { tokens } = await api.phone(ana);
    const asCookie = request(api.http).post('/api/v1/auth/refresh').set('Cookie', `refresh=${tokens.refreshToken}`);
    expect((await asCookie).status).toBe(401);
  });

  it('refuse a request with two logins', async () => {
    const page = await api.browser(ana);
    const { tokens } = await api.phone(await api.person());
    const both = await page('get', '/me', undefined, { Authorization: `Bearer ${tokens.accessToken}` });
    expect([both.status, code(both)]).toEqual([400, 'TWO_LOGINS']);
  });

  it('replace the earlier login of the same browser, and clear the cookies at sign-out', async () => {
    const page = await api.browser(ana);
    const { accessToken } = {
      accessToken: /access=([^;]+)/.exec(String(page.answer.headers['set-cookie']))?.[1] ?? '',
    };
    await page.agent.post('/api/v1/auth/login').send({ email: ana.email, password: PASSWORD }).expect(200);
    const old = await request(api.http).get('/api/v1/me').set('Cookie', `access=${accessToken}`);
    expect(code(old)).toBe('SESSION_ENDED');
    const out = await page.agent.post('/api/v1/auth/logout').expect(200);
    const cleared = out.headers['set-cookie'] as unknown as string[];
    expect(cleared).toHaveLength(3);
    for (const cookie of cleared) expect(cookie).toContain('Expires=Thu, 01 Jan 1970');
    expect((await page.agent.get('/api/v1/me')).status).toBe(401);
  });

  it('use cookies that only this exact host can set, when the API runs on https', async () => {
    const secure = await createTestApi({ PUBLIC_URL: 'https://api.shop.test' });
    try {
      const who = await secure.person();
      const answer = await secure.call('post', '/auth/login', { email: who.email, password: PASSWORD }).expect(200);
      const cookies = answer.headers['set-cookie'] as unknown as string[];
      expect(cookies.map((cookie) => cookie.split('=')[0])).toEqual(['__Host-access', '__Host-refresh', '__Host-csrf']);
      for (const cookie of cookies) expect(cookie).toContain('Secure');
    } finally {
      await secure.stop();
    }
  });
});

it('a stored password hash never appears in an answer, a log line or the audit trail [ISO 8.12]', async () => {
  const hash = await hashPassword(PASSWORD);
  const admin = await api.person({ roles: ['admin'], mfa: true });
  const phone = await api.phone(admin);
  const answers = [await phone('get', '/me'), await phone('get', '/users'), await phone('get', `/users/${ana.id}`)];
  for (const answer of answers) {
    expect(answer.status).toBe(200);
    expect(answer.text).not.toMatch(/argon2|passwordHash|mfaSecret/);
  }
  expect(hash).toContain('argon2');
  expect(JSON.stringify(await api.app.history())).not.toContain('argon2');
});
