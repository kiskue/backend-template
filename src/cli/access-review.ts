import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { withDatabase } from '../app/database.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { COPY_FROM_SERVER } from '../modules/audit/evidence.js';
import { reviewAccess } from '../modules/users/access-review.js';
import { print, runCommand } from '../platform/cli/run.js';

const HELP = `Writes a spreadsheet of everyone who may do more than a normal customer, and what they may do.

  npm run access:review                 makes evidence/access-review-<date>.csv
  npm run access:review -- --out FILE   puts it somewhere else

Do this every three months on production. For each person ask: do they still need this?`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: { help: { type: 'boolean', default: false }, out: { type: 'string' } },
  });
  if (values.help) return print(HELP);
  const file = values.out ?? join('evidence', `access-review-${new Date().toISOString().slice(0, 10)}.csv`);
  const { csv, withAccess, others } = await withDatabase(config, 'app', async (db) => {
    await new AuditService(db).record({ action: 'access.reviewed' });
    return reviewAccess(db);
  });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, csv, { mode: 0o600 });
  print(`${withAccess} accounts with permissions are in ${file}. ${others} others have none`);
  if (config.deployed) print(COPY_FROM_SERVER);
});
