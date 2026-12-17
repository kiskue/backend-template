import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { DataSource } from 'typeorm';
import { openDatabase } from '../app/database.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { DigestService } from '../modules/audit/digest.service.js';
import {
  COPY_FROM_SERVER,
  jobHistory,
  personalColumns,
  securitySettings,
  type TestResults,
  testsByControl,
} from '../modules/audit/evidence.js';
import { reviewAccess } from '../modules/users/access-review.js';
import { print, runCommand, whoAmI } from '../platform/cli/run.js';

const HELP = `Collects evidence for an ISO 27001 auditor in one folder.

  npm run iso:evidence                    everything, including a run of all tests
  npm run iso:evidence -- --tests FILE    use these test results, for example from the last release on GitHub
  npm run iso:evidence -- --skip-tests    leave the tests out
  npm run iso:evidence -- --out FOLDER    default: evidence/<date>-<environment>

Run it on the production server too, with --skip-tests. Who has access there can only be seen there.`;

interface Part {
  file: string;
  shows: string;
  /** Numbers of Annex A. */
  controls: string;
  make(): string | Promise<string>;
}

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', default: false },
      tests: { type: 'string' },
      'skip-tests': { type: 'boolean', default: false },
      out: { type: 'string' },
    },
  });
  if (values.help) return print(HELP);
  const now = new Date();
  const folder = values.out ?? join('evidence', `${now.toISOString().slice(0, 10)}-${config.app.env}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });

  let db: DataSource | undefined;
  const database = async () => (db ??= await openDatabase(config, 'app'));
  const parts: Part[] = [
    {
      file: 'tests.md',
      shows: 'Which controls the tests check, and whether they passed',
      controls: '8.25 to 8.29',
      make: () => testsByControl(values.tests ? readResults(values.tests) : runTests(folder)).text,
    },
    {
      file: 'parts-list.json',
      shows: 'Every package in the program, as a CycloneDX parts list (SBOM)',
      controls: '5.21, 8.8',
      make: () => npm('sbom', '--sbom-format=cyclonedx', '--omit=dev'),
    },
    {
      file: 'vulnerabilities.json',
      shows: 'Known vulnerabilities in those packages today',
      controls: '8.8',
      make: () => npm('audit', '--json', '--omit=dev'),
    },
    {
      file: 'personal-data.csv',
      shows: 'Every column with personal or secret data',
      controls: '5.34, 8.11, 8.24',
      make: async () => personalColumns(await database()),
    },
    {
      file: 'access-review.csv',
      shows: 'Who may do what, and who may no longer need it',
      controls: '5.15 to 5.18, 8.2',
      async make() {
        await new AuditService(await database()).record({ action: 'access.reviewed' });
        return (await reviewAccess(await database())).csv;
      },
    },
    {
      file: 'audit-trail.json',
      shows: 'A check whether the audit trail is still as it was written',
      controls: '5.33, 8.15',
      make: async () =>
        JSON.stringify(await new DigestService(await database(), config.secrets.encryption).verify(), null, 2),
    },
    {
      file: 'jobs.csv',
      shows: 'Scheduled jobs of the last 90 days, including backups and their tests',
      controls: '8.10, 8.13, 8.16',
      make: async () => jobHistory(await database()),
    },
    {
      file: 'settings.md',
      shows: 'Settings that matter for security',
      controls: '8.5, 8.9',
      make: () => securitySettings(config),
    },
  ];

  const done: Part[] = [];
  const missing: string[] = [];
  try {
    for (const part of parts) {
      if (part.file === 'tests.md' && values['skip-tests']) continue;
      print(`${part.file}: ${part.shows}`);
      try {
        writeFileSync(join(folder, part.file), await part.make(), { mode: 0o600 });
        done.push(part);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        missing.push(`- ${part.file}: ${reason.split('\n')[0]}`);
        print(`  Not possible: ${reason}`);
      }
    }
  } finally {
    await db?.destroy();
  }
  const index = [
    '# Evidence for ISO/IEC 27001:2022',
    `Made on ${now.toISOString()} by ${whoAmI()}, for ${config.app.title} on "${config.app.env}" (build ${config.app.commit}).`,
    `| File | Shows | Annex A |\n|---|---|---|\n${done.map((part) => `| ${part.file} | ${part.shows} | ${part.controls} |`).join('\n')}`,
    ...(missing.length > 0 ? [`Missing:\n\n${missing.join('\n')}`] : []),
    'What each control means for this program is in docs/iso27001/control-map.md.',
  ];
  writeFileSync(join(folder, 'README.md'), `${index.join('\n\n')}\n`, { mode: 0o600 });
  print(`\nEverything is in ${folder}. It contains names and email addresses, so share it only with the auditor`);
  if (config.deployed) print(COPY_FROM_SERVER);
  return missing.length > 0 ? 1 : 0;
});

function readResults(file: string): TestResults {
  return JSON.parse(readFileSync(file, 'utf8')) as TestResults;
}

/** Failing tests are evidence too, so they don't stop the rest. */
function runTests(folder: string): TestResults {
  const vitest = join('node_modules', 'vitest', 'vitest.mjs');
  if (!existsSync(vitest)) throw new Error('This server has no test tools. Use --tests with the results from GitHub');
  const file = join(folder, 'tests.json');
  rmSync(file, { force: true });
  spawnSync(process.execPath, [vitest, 'run', '--reporter=json', `--outputFile=${file}`], { stdio: 'inherit' });
  if (!existsSync(file)) throw new Error('The tests did not start. Is Docker running?');
  return readResults(file);
}

function npm(...args: string[]): string {
  const command = `npm ${args.join(' ')}`;
  // On Windows, npm is a script that only a shell can start. All arguments are fixed texts.
  const { stdout, stderr, error } = spawnSync(command, { shell: true, encoding: 'utf8', maxBuffer: 2 ** 28 });
  // `npm audit` ends with an error when it finds something, but it still prints the list.
  if (error || !stdout.trim().startsWith('{')) {
    throw new Error(`"${command}" did not work. ${error?.message ?? stderr.trim().slice(0, 300)}`);
  }
  return stdout;
}
