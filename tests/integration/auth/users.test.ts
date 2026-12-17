import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS } from '../../../src/modules/roles/permissions.js';
import { createTestApi, PASSWORD, type Call, type Person, type TestApi } from '../../support/api.js';

let api: TestApi;
let admin: Person;
/** Calls the API as the admin. */
let desk: Call;
beforeAll(async () => {
  api = await createTestApi();
  admin = await api.person({ email: 'admin@shop.test', name: 'The Admin', roles: ['admin'], mfa: true });
});
afterAll(() => api.stop());
beforeEach(async () => {
  await api.resetLimits();
  desk = await api.phone(admin);
});

type Answer = { status: number; body: unknown };
const code = (response: Answer) => (response.body as { code: string }).code;
const data = <T>(response: Answer) => (response.body as { data: T }).data;
const problem = (response: Answer) => [response.status, code(response)];
const login = (email: string) => api.call('post', '/auth/login', { email, password: PASSWORD, client: 'mobile' });

let roleCount = 0;
async function newRole(changes: object = {}): Promise<{ id: string; name: string }> {
  roleCount += 1;
  const role = {
    name: `Team ${roleCount}`,
    description: 'For a test',
    requiresMfa: false,
    permissions: [],
    ...changes,
  };
  return data(await desk('post', '/roles', role).expect(201));
}
const give = (person: Person, ...roles: { id: string }[]) =>
  desk('put', `/users/${person.id}/roles`, { roleIds: roles.map((role) => role.id) }).expect(200);

describe('users [ISO 5.16]', () => {
  it('are listed newest first, a page at a time', async () => {
    const [first, second, third] = [await api.person(), await api.person({ mfa: true }), await api.person()];
    const page = (await desk('get', '/users?limit=2').expect(200)).body as {
      data: { id: string }[];
      meta: { nextCursor: string };
    };
    expect(page.data).toMatchObject([
      { id: third.id, email: third.email, status: 'active', mfaEnabled: false, roles: [{ name: 'user' }] },
      { id: second.id, mfaEnabled: true },
    ]);
    const next = await desk('get', `/users?limit=1&cursor=${page.meta.nextCursor}`).expect(200);
    expect(data<object[]>(next)).toMatchObject([{ id: first.id }]);
    expect(problem(await desk('get', '/users?cursor=Jw'))).toEqual([400, 'INVALID_CURSOR']);
  });

  it('can be searched by the start of the email or name, in any language', async () => {
    const nina = await api.person({ email: 'nina_1@shop.test', name: 'Niña 100% Peña' });
    const other = await api.person({ email: 'ninax1@shop.test', name: 'Someone Else' });
    const search = async (text: string) =>
      data<{ id: string }[]>(await desk('get', `/users?search=${encodeURIComponent(text)}`).expect(200)).map(
        (user) => user.id,
      );
    expect(await search('NINA')).toEqual([other.id, nina.id]);
    expect(await search('Nina_1@shop')).toEqual([nina.id]);
    expect(await search('niña 100%')).toEqual([nina.id]);
    expect(await search('日本')).toEqual([]);
    for (const wildcard of ['%else', '__na', '\\\\']) expect(await search(wildcard), wildcard).toEqual([]);

    const off = await api.person({ status: 'disabled' });
    const disabled = data<{ id: string }[]>(await desk('get', '/users?status=disabled').expect(200));
    expect(disabled.map((user) => user.id)).toEqual([off.id]);
  });

  it('are invited by email and start with only the basic role', async () => {
    const invite = () => desk('post', '/users', { email: ' New@Shop.test', name: 'New Person' });
    const user = data<{ id: string }>(await invite().expect(201));
    expect(user).toMatchObject({ email: 'new@shop.test', status: 'invited', roles: [{ name: 'user' }] });
    expect(problem(await invite())).toEqual([409, 'EMAIL_IN_USE']);
    const first = await api.linkTo('new@shop.test');
    await desk('post', `/users/${user.id}/invitation`).expect(200);
    const second = await api.linkTo('new@shop.test');
    const accept = (token: string) =>
      api.call('post', '/auth/invitation/accept', { token, password: PASSWORD, client: 'mobile' });
    await accept(second).expect(200);
    expect(code(await accept(first))).toBe('LINK_NOT_VALID');
    expect(problem(await desk('post', `/users/${user.id}/invitation`))).toEqual([409, 'NOT_INVITED']);
  });

  it('who are disabled are signed out at once, and old sessions stay closed afterwards', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    const change = (disabled: boolean) => desk('patch', `/users/${ana.id}`, { disabled }).expect(200);
    expect(data(await change(true))).toMatchObject({ status: 'disabled' });
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect(problem(await login(ana.email))).toEqual([401, 'LOGIN_FAILED']);
    expect(data(await change(false))).toMatchObject({ status: 'active' });
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect(await api.app.history({ action: 'update', entity: 'users', entityId: ana.id })).toMatchObject([
      { actorId: admin.id, changes: { status: { old: 'active', new: 'disabled' } } },
      { actorId: admin.id, changes: { status: { old: 'disabled', new: 'active' }, passwordHash: { old: '[secret]' } } },
    ]);
  });

  it('who are enabled again choose a new password, because a thief may know the old one', async () => {
    const ana = await api.person({ mfa: true });
    for (const disabled of [true, false]) await desk('patch', `/users/${ana.id}`, { disabled }).expect(200);
    expect(problem(await login(ana.email))).toEqual([401, 'LOGIN_FAILED']);
    const token = await api.linkTo(ana.email);
    expect(api.subjectsTo(ana.email).at(-1)).toBe('You can use Test Shop again');
    const password = 'seven paper boats at noon';
    await api.call('post', '/auth/reset-password', { token, password }).expect(200);
    expect(problem(await login(ana.email))).toEqual([401, 'LOGIN_FAILED']);
    // Two-step sign-in stays on.
    expect((await (await api.phone(ana, password))('get', '/me').expect(200)).body).toMatchObject({
      data: { mfa: { enabled: true } },
    });
    const sent = await api.app.history({ action: 'password.link-sent', entityId: ana.id });
    expect(sent).toMatchObject([{ actorId: admin.id, details: { why: 'account-enabled' } }]);
  });

  it('can be signed out everywhere, for example when a phone is stolen', async () => {
    const ana = await api.person();
    const [phone, tablet] = [await api.phone(ana), await api.phone(ana)];
    await desk('delete', `/users/${ana.id}/sessions`).expect(200);
    expect([code(await phone('get', '/me')), code(await tablet('get', '/me'))]).toEqual([
      'SESSION_ENDED',
      'SESSION_ENDED',
    ]);
  });

  it('are not found when they do not exist, whatever is asked', async () => {
    const nobody = `/users/${randomUUID()}`;
    for (const response of [
      await desk('get', nobody),
      await desk('patch', nobody, { name: 'X' }),
      await desk('put', `${nobody}/roles`, { roleIds: [] }),
      await desk('post', `${nobody}/invitation`),
      await desk('delete', `${nobody}/sessions`),
      await desk('delete', `${nobody}/mfa`),
      await desk('delete', nobody),
    ]) {
      expect(problem(response)).toEqual([404, 'NOT_FOUND']);
    }
    expect(problem(await desk('get', "/users/1'%20OR%201=1"))).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('that someone looks at are recorded [ISO 8.15]', async () => {
    const ana = await api.person();
    await desk('get', `/users/${ana.id}`).expect(200);
    expect(await api.app.history({ action: 'viewed', entityId: ana.id })).toMatchObject([
      { entity: 'users', actorType: 'user', actorId: admin.id, apiVersion: 'v1' },
    ]);
    // A change that changes nothing also shows who it is.
    await desk('patch', `/users/${ana.id}`, {}).expect(200);
    expect(await api.app.history({ action: 'viewed', entityId: ana.id })).toHaveLength(2);

    const before = (await api.app.history({ action: 'viewed' })).length;
    await desk('get', `/users?search=${ana.email}&status=active`).expect(200);
    await desk('get', '/users?search=nobody-has-this-name').expect(200);
    const lists = (await api.app.history({ action: 'viewed' })).slice(before);
    const search = `${ana.email.charAt(0)}***@shop.test`;
    expect(lists).toMatchObject([
      { entity: 'users', entityId: null, details: { people: 1, search, status: 'active' } },
    ]);
  });
});

describe('erasing an account [ISO 5.34] [ISO 8.10]', () => {
  /** Everything in all three databases, as text. */
  async function everything(): Promise<string> {
    const { name, auditName, trashName } = api.app.config.db;
    const [tables] = await api.app.admin.query(
      'SELECT table_schema AS `schema`, table_name AS name FROM information_schema.tables WHERE table_schema IN (?)',
      [[name, auditName, trashName]],
    );
    const rows: unknown[] = [];
    for (const table of tables as { schema: string; name: string }[]) {
      rows.push(...((await api.app.admin.query('SELECT * FROM ??.??', [table.schema, table.name]))[0] as unknown[]));
    }
    expect(rows.length).toBeGreaterThan(10);
    return JSON.stringify(rows);
  }

  it('removes everything that says who it was, and keeps the history', async () => {
    const ana = await api.person({ email: 'forget.me@shop.test', name: 'Forget Me Please', mfa: true });
    const phone = await api.phone(ana);
    await phone('patch', '/me', { name: 'Forget Me Now' }).expect(200);
    await api.call('post', '/auth/forgot-password', { email: ana.email }).expect(202);
    await api.runJobs();
    expect(await everything()).toMatch(/forget\.me@shop|Forget Me/);

    await desk('delete', `/users/${ana.id}`).expect(200);
    expect(await everything()).not.toMatch(/forget\.me@shop|Forget Me/i);
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect(data(await desk('get', `/users/${ana.id}`))).toMatchObject({
      email: `${ana.id}@erased.invalid`,
      name: 'Erased account',
      status: 'erased',
      mfaEnabled: false,
      roles: [],
    });
    expect(await api.app.history({ entityId: ana.id })).not.toHaveLength(0);
    for (const response of [
      await desk('patch', `/users/${ana.id}`, { disabled: false }),
      await desk('put', `/users/${ana.id}/roles`, { roleIds: [] }),
      await desk('delete', `/users/${ana.id}`),
    ]) {
      expect(problem(response)).toEqual([404, 'NOT_FOUND']);
    }
    // The address can be used for a new account.
    await desk('post', '/users', { email: 'forget.me@shop.test', name: 'Back Again' }).expect(201);
  });

  it('can be done by its owner, with the password and a code', async () => {
    const ana = await api.person({ mfa: true });
    const phone = await api.phone(ana);
    const erase = (body: object) => phone('post', '/me/erase', body);
    expect((await erase({ password: 'wrong', code: '000000' })).body).toMatchObject({
      errors: [{ field: 'password' }],
    });
    expect((await erase({ password: PASSWORD })).body).toMatchObject({ errors: [{ field: 'code' }] });
    expect(code(await erase({ password: PASSWORD, code: '000000' }))).toBe('CODE_NOT_VALID');
    await erase({ password: PASSWORD, code: await ana.code() }).expect(200);
    expect(code(await phone('get', '/me'))).toBe('SESSION_ENDED');
    expect(problem(await login(ana.email))).toEqual([401, 'LOGIN_FAILED']);
  });
});

describe('roles [ISO 5.15]', () => {
  it('take effect on the next request, and every change is recorded', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    const may = async () => [(await phone('get', '/users')).status, (await phone('get', '/roles')).status];
    expect(await may()).toEqual([403, 403]);
    const role = await newRole({ permissions: ['users.read'] });
    expect(data(await give(ana, role))).toMatchObject({ roles: [{ name: 'user' }, { name: role.name }] });
    expect(await may()).toEqual([200, 403]);
    await desk('patch', `/roles/${role.id}`, { permissions: ['roles.read'] }).expect(200);
    expect(await may()).toEqual([403, 200]);
    await give(ana);
    expect(await may()).toEqual([403, 403]);

    const entries = await api.app.history({ actorId: admin.id, entity: 'role_permissions' });
    expect(entries.filter((entry) => entry.entityId?.startsWith(role.id)).map((entry) => entry.action)).toEqual([
      'create',
      'delete',
      'create',
    ]);
    expect(await api.app.history({ action: 'access.refused', actorId: ana.id })).not.toHaveLength(0);
  });

  it('are deleted only when nobody has them', async () => {
    const ana = await api.person();
    const role = await newRole({ permissions: ['users.read'] });
    await give(ana, role);
    const refused = await desk('delete', `/roles/${role.id}`);
    expect(refused.body).toMatchObject({ code: 'ROLE_IN_USE', error: { users: 1 } });
    await give(ana);
    await desk('delete', `/roles/${role.id}`).expect(200);
    expect(problem(await desk('delete', `/roles/${role.id}`))).toEqual([404, 'NOT_FOUND']);
    expect((await desk('put', `/users/${ana.id}/roles`, { roleIds: [role.id] })).body).toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [{ field: 'roleIds' }],
    });
  });

  it('that come with the system stay, and nobody can make a second one that looks the same', async () => {
    const roles = data<{ id: string; name: string; permissions: string[] }[]>(await desk('get', '/roles').expect(200));
    const [adminRole, basic] = ['admin', 'user'].map((name) => roles.find((role) => role.name === name));
    expect(adminRole?.permissions).toEqual(ALL_PERMISSIONS);
    for (const response of [
      await desk('patch', `/roles/${adminRole?.id ?? ''}`, { requiresMfa: false }),
      await desk('delete', `/roles/${adminRole?.id ?? ''}`),
      await desk('patch', `/roles/${basic?.id ?? ''}`, { name: 'everyone' }),
      await desk('delete', `/roles/${basic?.id ?? ''}`),
    ]) {
      expect(problem(response)).toEqual([409, 'BUILT_IN_ROLE']);
    }
    await desk('patch', `/roles/${basic?.id ?? ''}`, { description: 'Everyone' }).expect(200);
    for (const name of ['admin', 'ADMIN', ' Ádmin ']) {
      const copy = await desk('post', '/roles', { name, description: 'x', requiresMfa: false, permissions: [] });
      expect(problem(copy), name).toEqual([409, 'ALREADY_EXISTS']);
    }
  });

  it('refuse permissions that do not exist', async () => {
    const body = { name: 'Typo', description: 'x', requiresMfa: false, permissions: ['users.reed'] };
    expect((await desk('post', '/roles', body)).body).toMatchObject({ errors: [{ field: 'permissions.0' }] });
    const list = data<{ name: string; requiresMfa: boolean }[]>(await desk('get', '/permissions').expect(200));
    expect(list.map((permission) => permission.name)).toEqual(ALL_PERMISSIONS);
  });
});

describe('people who manage others [ISO 8.2]', () => {
  it('can never give, take or manage more than they have themselves', async () => {
    const lead = await api.person({ can: ['users.read', 'users.write', 'roles.read', 'roles.write'], mfa: true });
    const phone = await api.phone(lead);
    const ana = await api.person();
    const auditor = await api.person();
    const strong = await newRole({ permissions: ['audit.read'] });
    await give(auditor, strong);
    type Row = { id: string; name: string; permissions: string[] };
    const roles = data<Row[]>(await phone('get', '/roles').expect(200));
    const own = roles.find((role) => role.permissions.length === 4)?.id ?? '';
    const adminRole = roles.find((role) => role.name === 'admin')?.id ?? '';
    const more = { name: 'More', description: 'x', requiresMfa: false, permissions: ['users.read', 'audit.read'] };

    const refused: [string, Answer][] = [
      ['make a stronger role', await phone('post', '/roles', more)],
      ['make the own role stronger', await phone('patch', `/roles/${own}`, { permissions: ALL_PERMISSIONS })],
      ['weaken a stronger role', await phone('patch', `/roles/${strong.id}`, { permissions: [] })],
      ['delete a stronger role', await phone('delete', `/roles/${strong.id}`)],
      ['give a stronger role', await phone('put', `/users/${ana.id}/roles`, { roleIds: [strong.id] })],
      ['make an admin', await phone('put', `/users/${ana.id}/roles`, { roleIds: [adminRole] })],
      ['take a stronger role away', await phone('put', `/users/${auditor.id}/roles`, { roleIds: [] })],
      ['disable someone stronger', await phone('patch', `/users/${auditor.id}`, { disabled: true })],
      ['disable the admin', await phone('patch', `/users/${admin.id}`, { disabled: true })],
      ['sign the admin out', await phone('delete', `/users/${admin.id}/sessions`)],
      ["turn off the admin's codes", await phone('delete', `/users/${admin.id}/mfa`)],
      ['erase the admin', await phone('delete', `/users/${admin.id}`)],
    ];
    for (const [what, response] of refused) expect(problem(response), what).toEqual([403, 'MORE_ACCESS_NEEDED']);
    for (const response of [
      await phone('put', `/users/${lead.id}/roles`, { roleIds: [own] }),
      await phone('patch', `/users/${lead.id}`, { disabled: false }),
      await phone('delete', `/users/${lead.id}`),
    ]) {
      expect(problem(response)).toEqual([403, 'OWN_ACCOUNT']);
    }
    expect((await desk('get', '/me')).status, 'the admin is still signed in').toBe(200);

    // Everything within their own rights works.
    const less = data<Row>(await phone('post', '/roles', { ...more, permissions: ['users.read'] }).expect(201));
    await phone('put', `/users/${ana.id}/roles`, { roleIds: [less.id] }).expect(200);
    await phone('patch', `/users/${ana.id}`, { name: 'Ana', disabled: true }).expect(200);
  });

  it('always keep one working admin, also when two admins remove each other at the same moment', async () => {
    const other = await api.person({ can: ALL_PERMISSIONS, mfa: true });
    const phone = await api.phone(other);
    for (const response of [
      await phone('patch', `/users/${admin.id}`, { disabled: true }),
      await phone('put', `/users/${admin.id}/roles`, { roleIds: [] }),
      await phone('delete', `/users/${admin.id}`),
      await desk('post', '/me/erase', { password: PASSWORD, code: await admin.code() }),
    ]) {
      expect(problem(response)).toEqual([409, 'LAST_ADMIN']);
    }

    const second = await api.person({ roles: ['admin'], mfa: true });
    for (let round = 0; round < 5; round += 1) {
      const [one, two] = [await api.phone(admin), await api.phone(second)];
      const answers = await Promise.all([
        one('patch', `/users/${second.id}`, { disabled: true }),
        two('patch', `/users/${admin.id}`, { disabled: true }),
      ]);
      const done = answers.filter((answer) => answer.status === 200);
      expect(done, JSON.stringify(answers.map((answer) => answer.body as object))).toHaveLength(1);
      await api.app.admin.query("UPDATE users SET status = 'active' WHERE id IN (?)", [[admin.id, second.id]]);
      await api.resetLimits();
    }
    await api.app.admin.query("UPDATE users SET status = 'disabled' WHERE id = ?", [second.id]);
  });
});
