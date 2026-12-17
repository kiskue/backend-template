import { parseArgs } from 'node:util';
import { openDatabase } from '../app/database.js';
import { addBuiltInRoles } from '../modules/roles/roles.service.js';
import { terminal } from '../platform/cli/prompt.js';
import { print, runCommand, whoAmI } from '../platform/cli/run.js';
import { migrationStatus, runMigrations } from '../platform/db/schema/migrations.js';

const HELP = `Runs the SQL files in migrations/ that haven't run on this database yet.

  npm run db:migrate                                run them; asks before anything is deleted
  npm run db:migrate -- --plan                      only list them, as JSON
  npm run db:migrate -- --delete items.nickname     allow exactly this deletion without asking
  npm run db:migrate -- --accept-declared           allow deletions named in the files (not on production)`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: {
      plan: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      'accept-declared': { type: 'boolean', default: false },
      delete: { type: 'string', multiple: true, default: [] },
    },
  });
  if (values.help) return print(HELP);
  const db = await openDatabase(config, 'migrator');
  const directory = 'migrations';
  try {
    if (values.plan) {
      const { pending } = await migrationStatus({ db, config, directory });
      const deletions = [...new Set(pending.flatMap((file) => file.deletions))];
      return print(JSON.stringify({ files: pending.map((file) => file.name), deletions }));
    }
    const done = await runMigrations({
      db,
      config,
      directory,
      prompter: terminal,
      print,
      appliedBy: whoAmI(),
      deletes: values.delete,
      acceptDeclared: values['accept-declared'],
    });
    await addBuiltInRoles(db);
    print(done.length === 0 ? 'The database is up to date' : `Done: ${done.length} file(s)`);
  } finally {
    await db.destroy();
  }
});
