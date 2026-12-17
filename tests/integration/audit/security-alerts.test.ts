import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SCHEDULES } from '../../../src/jobs/index.js';
import { SecurityAlerts } from '../../../src/modules/audit/security-alerts.js';
import { JobRun } from '../../../src/platform/jobs/job-run.entity.js';
import { createTestApi, type TestApi } from '../../support/api.js';

let api: TestApi;
let alerts: { kind: string; summary: string; details?: Record<string, unknown> }[] = [];
let security: SecurityAlerts;
beforeAll(async () => {
  api = await createTestApi();
  const tell = (kind: string, summary: string, details?: Record<string, unknown>) =>
    Promise.resolve(void alerts.push({ kind, summary, ...(details ? { details } : {}) }));
  security = new SecurityAlerts(api.container.db, { tell });
});
afterAll(() => api.stop());
beforeEach(async () => {
  alerts = [];
  await api.app.admin.query(`DELETE FROM \`${api.app.config.db.auditName}\`.audit_logs`);
});

const now = new Date('2026-12-16T08:00:00Z');
const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);

async function happened(action: string, times: number, changes: object = {}): Promise<void> {
  const entry = { action, actorType: 'anonymous', requestId: randomUUID(), occurredAt: ago(120) };
  const { admin, config } = api.app;
  for (let index = 0; index < times; index += 1) {
    const row = { ...entry, entityId: randomUUID(), ...changes };
    await admin.query(`INSERT INTO \`${config.db.auditName}\`.audit_logs SET ?`, row);
  }
}

describe('patterns in the history that a person should look at [ISO 8.16]', () => {
  it('many failed logins, with where they came from', async () => {
    await happened('login.failed', 40, { ip: '203.0.113.5' });
    await happened('login.failed', 15, { ip: '203.0.113.6' });
    await happened('login.success', 10);
    await security.check(null, now);
    expect(alerts).toEqual([
      {
        kind: 'security.failed-logins',
        summary: 'Many logins fail',
        details: {
          failed: 55,
          worked: 10,
          addresses: ['203.0.113.5 (40)', '203.0.113.6 (15)'],
          next: expect.any(String) as string,
        },
      },
    ]);
  });

  it('but not the typing mistakes of a busy morning', async () => {
    await happened('login.failed', 60);
    await happened('login.success', 90);
    await security.check(null, now);
    expect(alerts).toEqual([]);
  });

  it('many failed logins that hide behind one account that signs in again and again', async () => {
    await happened('login.failed', 60);
    await happened('login.success', 90, { entityId: randomUUID() });
    await security.check(null, now);
    expect(alerts).toMatchObject([{ kind: 'security.failed-logins', details: { failed: 60, worked: 1 } }]);
  });

  it('one account that tries many things it may not do', async () => {
    const [curious, normal] = [randomUUID(), randomUUID()];
    await happened('access.refused', 10, { actorType: 'user', actorId: curious });
    await happened('access.refused', 9, { actorType: 'user', actorId: normal });
    await security.check(null, now);
    expect(alerts).toMatchObject([{ kind: `security.refused:${curious}`, details: { account: curious, routes: 10 } }]);
  });

  it('a new administrator, and who made them one', async () => {
    const boss = await api.person({ roles: ['admin'], mfa: true });
    const person = await api.person();
    await api.resetLimits();
    const as = await api.phone(boss);
    const roles = (await as('get', '/roles').expect(200)).body as { data: { id: string; name: string }[] };
    const admin = roles.data.find(({ name }) => name === 'admin');
    await as('put', `/users/${person.id}/roles`, { roleIds: [admin?.id] }).expect(200);
    await security.check(ago(3600), new Date(Date.now() + 120_000));
    expect(alerts).toContainEqual({
      kind: `security.new-admin:${person.id}`,
      summary: 'Somebody became an administrator',
      details: { account: person.id, by: `user ${boss.id}` },
    });
  });
});

describe('each check', () => {
  it('starts where the last one ended, and leaves the last minute to the next one', async () => {
    const seen = await security.check(ago(600), now);
    expect(seen).toEqual(ago(60));
    const account = { actorType: 'user', actorId: randomUUID() };
    await happened('access.refused', 10, { ...account, occurredAt: ago(60) });
    await happened('access.refused', 10, { ...account, occurredAt: ago(61) });
    await security.check(seen, ago(-300));
    expect(alerts).toMatchObject([{ details: { routes: 10 } }]);
  });

  it('looks back one day at most, for example after the worker was off for a week', async () => {
    await happened('access.refused', 10, { actorId: randomUUID(), occurredAt: ago(25 * 3600) });
    await happened('access.refused', 10, { actorId: randomUUID(), occurredAt: ago(23 * 3600) });
    await security.check(ago(7 * 86_400), now);
    expect(alerts).toHaveLength(1);
  });

  it('remembers in the history of jobs how far it came', async () => {
    const job = SCHEDULES.find(({ name }) => name === 'audit.security-alerts');
    const context = { logger: api.container.logger, attempt: 1, signal: new AbortController().signal };
    const first = (await job?.run(api.container, context)) as { seen: Date };
    const [startedAt, finishedAt] = [new Date(), new Date()];
    const details = JSON.parse(JSON.stringify(first)) as Record<string, unknown>;
    const run = { name: 'audit.security-alerts', startedAt, finishedAt, status: 'done' as const, details };
    await api.container.db.getRepository(JobRun).save(Object.assign(new JobRun(), run));
    const mails = api.emails.length;
    // Later than where the first one ended, and the check after it must still find it.
    const occurredAt = new Date(first.seen.getTime() + 1);
    await happened('access.refused', 12, { actorId: randomUUID(), occurredAt });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await job?.run(api.container, context);
    expect(api.emails.slice(mails).map(({ subject }) => subject)).toEqual([
      expect.stringContaining('One account tries many things that it may not do'),
    ]);
  });
});
