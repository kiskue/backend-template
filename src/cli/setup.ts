import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { DataSource } from 'typeorm';
import { openDatabase } from '../app/database.js';
import { listKeys, rotateKeys } from '../modules/auth/keys.js';
import { hashPassword } from '../modules/auth/passwords.js';
import { ADMIN, addBuiltInRoles, BASIC, RolesService } from '../modules/roles/roles.service.js';
import { newUser, User } from '../modules/users/user.entity.js';
import { fillExample, toAppName } from '../platform/cli/env-file.js';
import { terminal } from '../platform/cli/prompt.js';
import { print, runCommand, whoAmI } from '../platform/cli/run.js';
import { randomToken } from '../platform/crypto.js';
import { connectAdmin, createDatabase } from '../platform/db/logins.js';
import { runMigrations, SchemaError } from '../platform/db/schema/migrations.js';
import { inTransaction } from '../platform/db/transaction.js';

/** Prepares a developer's PC: settings, containers, database. Safe to run again. */
async function prepare(): Promise<void> {
  if (existsSync('.env')) print('Using the .env that is already here');
  else {
    writeFileSync('.env', await fillExample(readFileSync('.env.example', 'utf8'), toAppName(basename(process.cwd()))), {
      mode: 0o600,
    });
    print('Created .env with new random secrets');
  }
}

function startContainers(): void {
  print('Starting MySQL, Redis and the test mailbox in Docker...');
  const { status, error } = spawnSync('docker', ['compose', 'up', '--detach', '--wait'], { stdio: 'inherit' });
  if (status !== 0 || error) {
    throw new SchemaError(
      'Docker could not start them. Open Docker Desktop, wait until it is ready, and run this again',
    );
  }
}

const ANOTHER_DATABASE = `If this local database was made with another .env, put its DB_ROOT_PASSWORD back. Or delete the database
with "docker compose down --volumes", and run this again`;

/** Only on a developer's PC. On a server, `admin` prints a link instead, so no password is ever shown. */
async function addFirstAdmin(db: DataSource): Promise<string | undefined> {
  if (await db.getRepository(User).exists()) return undefined;
  const password = randomToken(15);
  const user = newUser({ email: 'admin@example.com', name: 'Admin', status: 'active' });
  user.passwordHash = await hashPassword(password);
  const roles = new RolesService(db);
  await inTransaction(db, async (tx) => {
    await tx.save(user);
    await roles.add(tx, user.id, BASIC);
    await roles.add(tx, user.id, ADMIN);
  });
  return password;
}

await prepare();
// runCommand reads the new .env.
await runCommand(async (config) => {
  if (config.deployed) throw new SchemaError('This command is only for your own PC. For servers see docs/deploy.md');
  if (listKeys(config.auth.keysDir).length === 0) await rotateKeys(config.auth.keysDir);
  startContainers();
  const root = { user: 'root', password: process.env.DB_ROOT_PASSWORD ?? '' };
  const admin = await connectAdmin(config, root, ANOTHER_DATABASE);
  await createDatabase(admin, config).finally(() => admin.end());
  const db = await openDatabase(config, 'migrator');
  try {
    await runMigrations({ db, config, directory: 'migrations', prompter: terminal, print, appliedBy: whoAmI() });
    await addBuiltInRoles(db);
    const password = await addFirstAdmin(db);
    const { publicUrl } = config.app;
    print('\nReady. Start everything with: npm run dev');
    print(`  API       ${publicUrl}\n  API docs  ${publicUrl}/docs/v1`);
    print(`  Emails    http://localhost:${process.env.MAIL_UI_PORT ?? 8025}`);
    if (password) print(`  Admin     admin@example.com, password ${password} (shown only now)`);
  } finally {
    await db.destroy();
  }
});
