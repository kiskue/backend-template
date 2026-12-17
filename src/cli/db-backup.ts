import { parseArgs } from 'node:util';
import { print, runCommand } from '../platform/cli/run.js';
import { Backups } from '../platform/db/backup/backups.js';

const HELP = `Saves an encrypted copy of the database in BACKUP_DIR. The app can keep running.

  npm run db:backup

Every server does this by itself, each night and before each release. Only the keys in
DATA_ENCRYPTION_KEYS can open a copy. To test or use one: npm run db:restore -- --help`;

await runCommand(async (config) => {
  const { values } = parseArgs({ options: { help: { type: 'boolean', default: false } } });
  if (values.help) return print(HELP);
  if (config.backup.keepDays === 0) return print('Backups are switched off with BACKUP_KEEP_DAYS=0');
  const backups = new Backups(config);
  const saved = await backups.create();
  if (!saved) return print('The database has no tables yet, so there is nothing to save');
  const { file, tables, rows, megabytes } = saved;
  print(`Saved ${tables} tables with ${rows} rows as ${file} (${megabytes} MB) in ${config.backup.folder}`);
  const removed = await backups.removeOld();
  if (removed > 0) print(`Deleted ${removed} older than ${config.backup.keepDays} days`);
});
