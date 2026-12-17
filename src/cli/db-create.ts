import { parseArgs } from 'node:util';
import { print, runCommand } from '../platform/cli/run.js';
import { connectAdmin, createDatabase } from '../platform/db/logins.js';
import { SchemaError } from '../platform/db/schema/migrations.js';

const HELP = `Creates the schemas and the three restricted logins on a server. Safe to run again.

  DB_ADMIN_USER=... DB_ADMIN_PASSWORD=... npm run db:create
  --from-host 10.0.0.5     only allow these logins from this address (default: this server, or any when MySQL is elsewhere)`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: { 'from-host': { type: 'string' }, help: { type: 'boolean', default: false } },
  });
  if (values.help) return print(HELP);
  const { DB_ADMIN_USER, DB_ADMIN_PASSWORD } = process.env;
  if (!DB_ADMIN_USER || !DB_ADMIN_PASSWORD)
    throw new SchemaError('Set DB_ADMIN_USER and DB_ADMIN_PASSWORD for this command');
  const login = { user: DB_ADMIN_USER, password: DB_ADMIN_PASSWORD };
  const advice = 'Check the name and password of the administrator, and DB_HOST and DB_PORT';
  const admin = await connectAdmin(config, login, advice);
  await createDatabase(admin, config, values['from-host']).finally(() => admin.end());
  print(`Created the schemas and logins for "${config.db.name}". Next: npm run db:migrate`);
});
