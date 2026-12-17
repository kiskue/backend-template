import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApi, type Call, type Person, type TestApi } from '../../support/api.js';

let api: TestApi;
let auditor: Person;
let desk: Call;
beforeAll(async () => {
  api = await createTestApi();
  auditor = await api.person({ can: ['audit.read', 'audit.export'], mfa: true });
});
afterAll(() => api.stop());
beforeEach(async () => {
  await api.resetLimits();
  desk = await api.phone(auditor);
});

interface Entry {
  seq: number;
  action: string;
  occurredAt: string;
}
const search = async (query: string) =>
  (await desk('get', `/audit-logs?${query}`).expect(200)).body as {
    data: Entry[];
    meta: { nextCursor: string | null };
  };
const wrongPassword = (email: string, userAgent = 'Firefox/145.0 (Windows)') =>
  api
    .call('post', '/auth/login', { email, password: 'wrong password, wrong' })
    .set('User-Agent', userAgent)
    .expect(401);

describe('searching the audit trail [ISO 8.15]', () => {
  it('finds entries by who, what, which record and when, newest first', async () => {
    const ana = await api.person();
    const phone = await api.phone(ana);
    await wrongPassword(ana.email);
    await phone('patch', '/me', { name: 'Ana Reyes' }).expect(200);

    const about = await search(`entity=users&entityId=${ana.id}`);
    expect(about.data.map((entry) => entry.action)).toEqual(['update', 'login.failed', 'login.success', 'create']);
    expect(about.data[0]).toMatchObject({
      actorType: 'user',
      actorId: ana.id,
      apiVersion: 'v1',
      changes: { name: { old: 'P***', new: 'A***' } },
    });
    expect((await search(`action=login.failed&entityId=${ana.id}`)).data).toHaveLength(1);
    expect((await search(`actorId=${ana.id}&entity=users`)).data.map((entry) => entry.action)).toEqual([
      'update',
      'login.success',
    ]);
    const moment = about.data[1]?.occurredAt ?? '';
    const since = await search(`entityId=${ana.id}&from=${moment}`);
    expect(since.data.map((entry) => entry.action)).toEqual(['update', 'login.failed']);
    const until = await search(`entityId=${ana.id}&from=${moment}&to=${moment}`);
    expect(until.data.map((entry) => entry.action)).toEqual(['login.failed']);
  });

  it('goes through the pages without missing or repeating an entry', async () => {
    const ana = await api.person();
    for (let i = 0; i < 4; i += 1) await wrongPassword(ana.email);
    const seen: number[] = [];
    let cursor = '';
    for (;;) {
      const page = await search(`entityId=${ana.id}&limit=2${cursor}`);
      seen.push(...page.data.map((entry) => entry.seq));
      if (page.meta.nextCursor === null) break;
      cursor = `&cursor=${page.meta.nextCursor}`;
    }
    expect(seen).toHaveLength(5);
    expect(seen).toEqual([...new Set(seen)].sort((a, b) => b - a));
  });

  it('refuses filters that make no sense', async () => {
    for (const query of ['from=yesterday', 'limit=0', 'limit=101', 'user=1', 'cursor=!!']) {
      expect((await desk('get', `/audit-logs?${query}`)).status, query).toBe(400);
    }
  });

  it('has no way to change or delete an entry', async () => {
    const { data } = await search('limit=1');
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      expect((await desk(method, '/audit-logs')).status).toBe(404);
      expect((await desk(method, `/audit-logs/${data[0]?.seq ?? 0}`)).status).toBe(404);
    }
  });
});

describe('exporting the audit trail [ISO 5.28]', () => {
  it('gives a file that Excel reads safely, and is recorded itself', async () => {
    const ana = await api.person();
    await wrongPassword(ana.email, '=HYPERLINK("https://evil.example")');
    const file = await desk('get', `/audit-logs/export?action=login.failed&entityId=${ana.id}`).expect(200);
    expect(file.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(file.headers['content-disposition']).toMatch(/^attachment; filename=audit-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(file.headers['cache-control']).toBe('no-store');
    const [header, row, end] = file.text.split('\r\n');
    expect(header).toMatch(/^\ufeff?occurredAt,actorType,actorId,action,/);
    expect(row).toContain(`anonymous,,login.failed,users,${ana.id},`);
    expect(row).toContain(`"'=HYPERLINK(""https://evil.example"")"`);
    expect(end).toBe('');
    expect(await api.app.history({ action: 'audit.exported' })).toMatchObject([
      { actorId: auditor.id, details: { action: 'login.failed', entityId: ana.id } },
    ]);
  });

  it('contains every entry, however many there are', async () => {
    const { auditName } = api.app.config.db;
    const id = '00000000-0000-4000-8000-000000000000';
    await api.app.admin.query(
      `INSERT INTO \`${auditName}\`.audit_logs (actorType, actorId, action, requestId)
       WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
       SELECT /*+ SET_VAR(cte_max_recursion_depth = 3000) */ 'job', CONCAT('line-', i), 'import', ? FROM n`,
      [id],
    );
    const file = await desk('get', '/audit-logs/export?action=import').expect(200);
    const lines = file.text.trim().split('\r\n').slice(1);
    expect(lines).toHaveLength(2500);
    expect(new Set(lines).size).toBe(2500);
  });

  it('needs its own permission and a recent code', async () => {
    const reader = await api.phone(await api.person({ can: ['audit.read'] }));
    expect((await reader('get', '/audit-logs')).status).toBe(200);
    expect((await reader('get', '/audit-logs/export')).body).toMatchObject({ code: 'FORBIDDEN' });
    await api.app.admin.query('UPDATE sessions SET mfaAt = mfaAt - INTERVAL 6 MINUTE WHERE userId = ?', [auditor.id]);
    expect((await desk('get', '/audit-logs/export')).body).toMatchObject({ code: 'MFA_REQUIRED' });
  });
});
