import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { User } from '../../../src/modules/users/user.entity.js';
import { createTestApi, type TestApi } from '../../support/api.js';

let api: TestApi;
let folder: string;
beforeAll(async () => {
  api = await createTestApi();
  folder = await mkdtemp(join(tmpdir(), 'commands-'));
  await api.person({ name: 'Boss', roles: ['admin'], mfa: true });
});
afterAll(async () => {
  await api.stop();
  await rm(folder, { recursive: true, force: true });
});

/** Runs a command as a real process. */
const run = (file: string, ...args: string[]) =>
  new Promise<{ code: number; output: string }>((done) => {
    const own = { BACKUP_DIR: folder, JWT_KEYS_DIR: join(folder, 'keys'), DEPLOY_ACTOR: 'juan' };
    const env = { ...process.env, ...api.app.env, ...own };
    execFile(process.execPath, ['--import', 'tsx', `src/cli/${file}.ts`, ...args], { env }, (error, stdout, stderr) =>
      done({ code: typeof error?.code === 'number' ? error.code : error ? -1 : 0, output: `${stdout}${stderr}` }),
    );
  });

// Loading all source files takes a few seconds, and much longer on a busy PC.
describe('commands', { timeout: 240_000 }, () => {
  it('db:backup and db:restore work together', async () => {
    const nothing = await run('db-restore');
    expect(nothing).toMatchObject({ code: 1, output: expect.stringContaining('There is no backup in') as string });
    const saved = await run('db-backup');
    expect(saved, saved.output).toMatchObject({ code: 0 });
    expect(saved.output).toMatch(/^Saved \d+ tables with \d+ rows as \S+\.sql\.gz\.enc \([\d.]+ MB\) in /);
    const tested = await run('db-restore');
    expect(tested, tested.output).toMatchObject({ code: 0 });
    expect(tested.output).toContain('Every table is exactly as it was');
    const [entry] = await api.app.history({ action: 'backup.tested' });
    expect(entry).toMatchObject({ actorType: 'system', actorId: 'juan', details: { problems: [] } });
    const live = await run('db-restore', '--live');
    expect(live).toMatchObject({ code: 1, output: expect.stringContaining('must be empty first') as string });
  });

  it('iso:evidence puts everything in one folder', async () => {
    const out = join(folder, 'evidence');
    const results = join(folder, 'results.json');
    const assertionResults = [{ fullName: 'keys work [ISO 8.24]', status: 'passed' }];
    await writeFile(results, JSON.stringify({ testResults: [{ assertionResults }] }));
    const { output } = await run('iso-evidence', '--out', out, '--tests', results);
    const files = await readdir(out);
    // The list of vulnerabilities comes from the internet, so it can be missing here.
    const expected = ['README.md', 'access-review.csv', 'audit-trail.json', 'jobs.csv', 'parts-list.json'];
    expect(files, output).toEqual(
      expect.arrayContaining([...expected, 'personal-data.csv', 'settings.md', 'tests.md']),
    );
    const read = (file: string) => readFile(join(out, file), 'utf8');
    expect(await read('README.md')).toContain('| access-review.csv | Who may do what');
    expect(await read('access-review.csv')).toContain('Boss,');
    expect(await read('personal-data.csv')).toMatch(/^users,mfaSecret,secret,yes\r$/m);
    expect(await read('tests.md')).toContain('## 8.24');
    expect(JSON.parse(await read('audit-trail.json'))).toMatchObject({ problem: null });
    expect(JSON.parse(await read('parts-list.json'))).toMatchObject({ bomFormat: 'CycloneDX' });
  });

  it('access:review and keys:rotate do what they say', async () => {
    const out = join(folder, 'access.csv');
    const review = await run('access-review', '--out', out);
    expect(review.output).toContain('1 accounts with permissions are in');
    expect(existsSync(out)).toBe(true);
    const keys = await run('keys-rotate', '--data');
    expect(keys, keys.output).toMatchObject({ code: 0 });
    expect(keys.output).toContain('users.mfaSecret: 0 encrypted again');
  });

  it('who replaces the key for logins, or starts a job by hand, is in the history [ISO 8.18]', async () => {
    const first = await run('keys-rotate', '--if-missing');
    expect(first, first.output).toMatchObject({ code: 0 });
    expect(await api.app.history({ action: 'signing-key.replaced' })).toEqual([]);
    const second = await run('keys-rotate');
    expect(second, second.output).toMatchObject({ code: 0 });
    const job = await run('jobs', '--run', 'cleanup.files');
    expect(job, job.output).toMatchObject({ code: 0, output: expect.stringMatching(/^\{"records":0,/m) as string });
    const retry = await run('jobs', '--retry', 'all');
    expect(retry.output).toContain('0 job(s) will run again');

    const entries = [
      ...(await api.app.history({ action: 'signing-key.replaced' })),
      ...(await api.app.history({ action: 'jobs.started-by-hand' })),
    ];
    expect(entries.map(({ actorId, details }) => ({ actorId, details }))).toEqual([
      { actorId: 'juan', details: expect.objectContaining({ leaked: false }) as object },
      { actorId: 'juan', details: { run: 'cleanup.files' } },
      { actorId: 'juan', details: { retry: 'all', jobs: 0 } },
    ]);
  });

  it('admin lets someone back in who lost the password and the phone, and prints nothing but the link', async () => {
    const { id, email } = await api.person({ name: 'Locked Out', roles: ['admin'], mfa: true });
    await rm(join(folder, 'keys'), { recursive: true });
    const noKey = await run('admin', '--email', email);
    expect(noKey.code).toBe(1);
    expect(noKey.output).toMatch(/^\s+The settings are not valid:\s+- JWT_KEYS_DIR: no signing key in .+\s+$/);
    expect((await run('keys-rotate')).code).toBe(0);
    const asked = await run('admin', '--email', email);
    expect(asked).toMatchObject({ code: 1, output: expect.stringContaining('Nothing was changed') as string });
    const { code, output } = await run('admin', '--email', email, '--yes');
    expect(code, output).toBe(0);
    expect(output.trim()).toMatch(/^Open this link to choose a password\. It works once:\s+http\S+#token=\S+$/);
    const user = await api.app.db.getRepository(User).findOneByOrFail({ id });
    expect([user.passwordHash, user.mfaSecret]).toEqual([null, null]);
  });
});
