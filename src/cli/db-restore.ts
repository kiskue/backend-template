import { parseArgs } from 'node:util';
import { withDatabase } from '../app/database.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { print, runCommand } from '../platform/cli/run.js';
import { Backups } from '../platform/db/backup/backups.js';
import { BackupError } from '../platform/db/backup/encrypted-file.js';

const HELP = `Tests a backup, or brings one back. Without options it changes nothing in the real database.

  npm run db:restore                  load the newest backup next to the database, compare every table, clean up
  npm run db:restore -- --file PATH   use this backup instead
  npm run db:restore -- --keep        leave it in "<DB_NAME>_restore", to look up old data
  npm run db:restore -- --live        put it into the real database, which must be empty
  npm run db:restore -- --sql         only print the SQL, for use with another tool. It is not encrypted any more`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', default: false },
      file: { type: 'string' },
      keep: { type: 'boolean', default: false },
      live: { type: 'boolean', default: false },
      sql: { type: 'boolean', default: false },
    },
  });
  if (values.help) return print(HELP);
  const backups = new Backups(config);
  const path = values.file ?? (await backups.list()).at(-1)?.path;
  if (!path) throw new BackupError(`There is no backup in ${config.backup.folder}. Name one with --file`);
  if (values.sql) {
    for await (const line of backups.read(path)) print(line);
    return;
  }
  const { problems, ...found } = values.live ? await backups.restore(path) : await backups.test(path, values);
  const action = values.live ? 'backup.restored' : 'backup.tested';
  await withDatabase(config, 'app', (db) => new AuditService(db).record({ action, details: { ...found, problems } }));
  print(`${found.file}: ${found.tables} tables with ${found.rows} rows`);
  if (problems.length > 0) {
    print(`These are not as they were:\n  ${problems.join('\n  ')}`);
    return 1;
  }
  print('Every table is exactly as it was');
  if (values.live) print('Next: run db:migrate, then start the API and the worker');
  else if (values.keep) print(`Look at it in "${config.db.restoreName}". The next test replaces it`);
});
