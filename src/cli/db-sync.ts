import { parseArgs } from 'node:util';
import { openDatabase } from '../app/database.js';
import { terminal } from '../platform/cli/prompt.js';
import { print, runCommand, whoAmI } from '../platform/cli/run.js';
import { compareSchema, syncDatabase } from '../platform/db/schema/sync.js';

const HELP = `Makes your local database match the code, and saves the change as an SQL file in migrations/.

  npm run db:sync                                   compare, ask when needed, apply
  npm run db:sync -- --check                        only compare; fails when the database is behind the code
  npm run db:sync -- --name add-sku                 choose the name of the SQL file

When nobody can answer questions:
  --yes                                             agree to changes that need a yes (never to deletions)
  --rename items.nickname=displayName               this column was renamed, keep its data
  --delete items.nickname                           delete exactly this column or table`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      name: { type: 'string' },
      delete: { type: 'string', multiple: true, default: [] },
      rename: { type: 'string', multiple: true, default: [] },
    },
  });
  if (values.help) return print(HELP);
  const db = await openDatabase(config, 'migrator');
  try {
    if (values.check) {
      const { missing, unused } = await compareSchema({ db, config });
      if (unused.length > 0) print(`No longer used by the code: ${unused.join(', ')}`);
      if (missing.length === 0) return print('The database has everything the code needs');
      print(
        `The database is behind the code:\n  - ${missing.join('\n  - ')}\nRun npm run db:sync and commit the SQL file`,
      );
      return 1;
    }
    await syncDatabase({
      db,
      config,
      directory: 'migrations',
      prompter: terminal,
      print,
      appliedBy: whoAmI(),
      yes: values.yes,
      deletes: values.delete,
      renames: values.rename,
      ...(values.name ? { name: values.name } : {}),
    });
  } finally {
    await db.destroy();
  }
});
