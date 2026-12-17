import type { DataSource } from 'typeorm';
import type { AppConfig } from '../../platform/config/config.js';
import { encryptedName } from '../../platform/db/columns.js';
import { type EntityClass, sensitivityOf } from '../../platform/db/policy.js';
import { JobRun } from '../../platform/jobs/job-run.entity.js';
import { cell } from './audit-reader.js';

/** What Vitest writes with `--reporter=json`, as far as it is used here. */
export interface TestResults {
  testResults: { assertionResults: { fullName: string; status: string }[] }[];
}

/** On a server these files are inside the running version, and old versions are deleted. */
export const COPY_FROM_SERVER = 'Copy it from this server, then delete it here. It disappears with an old release';

const csv = (rows: unknown[][]) => `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;

const CONTROLS = / ?\[ISO ([\d., ]+)\]/g;

/** Test names say which ISO 27001 controls they check, such as `[ISO 8.5, 8.24]`. */
export function testsByControl({ testResults }: TestResults): { text: string; failed: number; controls: number } {
  const tests = testResults.flatMap((file) => file.assertionResults);
  const controls = new Map<string, string[]>();
  for (const { fullName, status } of tests) {
    const line = `- ${status === 'passed' ? '' : `**${status}** `}${fullName.replaceAll(CONTROLS, '')}`;
    const numbers = [...fullName.matchAll(CONTROLS)].flatMap(([, list = '']) => list.split(/[ ,]+/));
    for (const number of new Set(numbers)) controls.set(number, [...(controls.get(number) ?? []), line]);
  }
  const sorted = [...controls].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
  const failed = tests.filter(({ status }) => status === 'failed').length;
  const text = [
    '# Tests by ISO 27001 control',
    `${tests.length} tests ran, and ${failed} of them failed. The ones below check a control of Annex A.`,
    ...sorted.map(([number, lines]) => `## ${number}\n\n${lines.join('\n')}`),
  ].join('\n\n');
  return { text: `${text}\n`, failed, controls: sorted.length };
}

/** Every column that was marked as personal or secret in the code. */
export function personalColumns(db: DataSource): string {
  const rows = db.entityMetadatas.flatMap(({ tableName, target, columns }) =>
    columns.flatMap(({ databaseName, propertyName, transformer }) => {
      const kind = sensitivityOf(target as EntityClass, propertyName);
      const encrypted = encryptedName(transformer) !== undefined;
      return kind || encrypted ? [[tableName, databaseName, kind ?? 'secret', encrypted ? 'yes' : 'no']] : [];
    }),
  );
  return csv([['table', 'column', 'kind', 'encrypted'], ...rows]);
}

/** How often each scheduled job ran in the last 90 days. Backups and their tests are in here too. */
export async function jobHistory(db: DataSource): Promise<string> {
  const rows = await db
    .createQueryBuilder(JobRun, 'run')
    .select('run.name', 'name')
    .addSelect('COUNT(*)', 'runs')
    .addSelect("SUM(run.status = 'failed')", 'failed')
    .addSelect('MIN(run.startedAt)', 'since')
    .addSelect("MAX(IF(run.status = 'done', run.startedAt, NULL))", 'lastSuccess')
    .groupBy('run.name')
    .orderBy('run.name')
    .getRawMany<Record<'name' | 'runs' | 'failed' | 'since' | 'lastSuccess', unknown>>();
  const lines = rows.map(({ name, runs, failed, since, lastSuccess }) => [name, runs, failed, since, lastSuccess]);
  return csv([['job', 'runs', 'failed', 'since', 'lastSuccess'], ...lines]);
}

/** The settings that matter for security. No secrets, and no addresses. */
export function securitySettings({ app, auth, backup, db, push, retention, storage }: AppConfig): string {
  const onOff = (value: boolean) => (value ? 'on' : 'off');
  const rows: [string, unknown][] = [
    ['Environment', app.env],
    ['Who may sign up', auth.signUp],
    ['Shortest password', `${auth.passwordMinLength} characters`],
    ['Passwords are compared with leaked ones', onOff(auth.passwordLeakCheck)],
    ['Two-step sign-in', auth.mfaRequired],
    ['Days until people sign in again', auth.sessionDays],
    ['Database', db.sameMachine ? 'on the same server' : `on another server, encryption ${onOff(db.tls)}`],
    ['Virus scanner for documents', onOff(storage.clamAv !== undefined)],
    ['Pushes to phones', push ? 'through Expo, without personal data' : 'off'],
    ['Days the audit trail is kept', retention.auditDays],
    ['Days a backup is kept', backup.keepDays || 'backups are made somewhere else'],
  ];
  return `# Security settings\n\n| Setting | Value |\n|---|---|\n${rows.map(([name, value]) => `| ${name} | ${String(value)} |`).join('\n')}\n`;
}
