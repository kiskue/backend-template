import { escape, escapeId } from 'mysql2';
import mysql, { type Connection } from 'mysql2/promise';
import type { AppConfig } from '../config/config.js';
import { connectionOptions, type LoginName, noConnection } from './data-source.js';
import { checkOwner, claimDatabase, OWNER_TABLE, type RunsSql } from './owner.js';
import { SchemaError } from './schema/error.js';

const CHARSET = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci';

/** Connects as the administrator of MySQL, who may create databases and logins. */
export function connectAdmin(
  config: AppConfig,
  login: { user: string; password: string },
  advice: string,
): Promise<Connection> {
  return mysql.createConnection({ ...connectionOptions(config, 'app'), ...login }).catch((error: unknown) => {
    throw noConnection(config, error, advice);
  });
}

/**
 * Creates the three schemas and the three logins, each with only the rights it needs.
 * `admin` is a connection that may create users. Safe to run again, also when another project uses the same server:
 * it never touches a database or a login that something else uses.
 *
 * `fromHost` is the only address from which the logins work. Without it that is this server when MySQL runs here
 * too, and otherwise any address. Logins that already exist for other addresses stay, with the same new password.
 */
export async function createDatabase(admin: Connection, config: AppConfig, fromHost?: string): Promise<void> {
  const { name, auditName, trashName, restoreName, logins, tls } = config.db;
  const { app, migrator, maintenance } = logins;
  if (!migrator || !maintenance) {
    throw new Error('Set DB_MIGRATOR_PASSWORD and DB_MAINTENANCE_PASSWORD first');
  }
  const db: RunsSql = { query: async (sql, values) => (await admin.query(sql, values))[0] };
  await refuseUsedNames(db, config, [app.user, migrator.user, maintenance.user]);
  for (const schema of [name, auditName, trashName]) {
    await admin.query(`CREATE DATABASE IF NOT EXISTS ${escapeId(schema)} ${CHARSET}`);
  }
  await claimDatabase(db, config);
  const accounts: Record<LoginName, { user: string; password: string; grants: [rights: string, schema: string][] }> = {
    app: {
      ...app,
      grants: [
        ['SELECT, INSERT, UPDATE, DELETE', name],
        ['SELECT, INSERT', auditName],
      ],
    },
    // It creates the last one itself when it tests a backup.
    migrator: {
      ...migrator,
      grants: [name, auditName, trashName, restoreName].map((schema) => ['ALL PRIVILEGES', schema]),
    },
    maintenance: {
      ...maintenance,
      grants: [
        ['SELECT, UPDATE, DELETE', auditName],
        ['SELECT, DROP', trashName],
        ['SELECT', name],
      ],
    },
  };
  const here = config.deployed && config.db.sameMachine ? await nameOfThisServer(db) : undefined;
  for (const { user, password, grants } of Object.values(accounts)) {
    const known = await hostsOf(db, user);
    for (const host of new Set([...known, fromHost ?? here ?? known[0] ?? '%'])) {
      const account = `${escape(user)}@${escape(host)}`;
      await admin.query(`CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY ${escape(password)}`);
      await admin.query(`ALTER USER ${account} IDENTIFIED BY ${escape(password)} REQUIRE ${tls ? 'SSL' : 'NONE'}`);
      for (const [rights, schema] of grants) {
        // "_" is a wildcard in schema grants, so `app_audit` would also match `appXaudit`.
        await admin.query(`GRANT ${rights} ON ${escapeId(schema, true).replaceAll('_', '\\_')}.* TO ${account}`);
      }
    }
  }
}

/** `localhost`, but `127.0.0.1` when MySQL is set to not look up names, and another address when it runs in Docker. */
async function nameOfThisServer(db: RunsSql): Promise<string> {
  const [row] = (await db.query("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS name")) as [{ name: string }];
  return row.name;
}

/** The addresses from which a login works. For MySQL, each of them is a login of its own. */
async function hostsOf(db: RunsSql, user: string): Promise<string[]> {
  const rows = await db.query('SELECT host AS name FROM mysql.user WHERE user = ? ORDER BY host', [user]);
  return (rows as { name: string }[]).map(({ name }) => name);
}

/** Another project on this server can have the same names, for example because both started from .env.example. */
async function refuseUsedNames(db: RunsSql, config: AppConfig, users: string[]): Promise<void> {
  const { name, auditName, trashName, restoreName } = config.db;
  const tables = (await db.query(
    'SELECT table_schema AS place, table_name AS name FROM information_schema.tables WHERE table_schema IN (?)',
    [[name, auditName, trashName]],
  )) as { place: string; name: string }[];
  if (tables.some((table) => table.name === OWNER_TABLE && table.place === auditName)) await checkOwner(db, config);
  else if (tables.length > 0) {
    throw new SchemaError(`Something else already uses the database "${tables[0]?.place}". Choose another DB_NAME`);
  }
  for (const user of users) {
    const isTheirs = `LEFT(grantee, CHAR_LENGTH(QUOTE(?)) + 1) = CONCAT(QUOTE(?), '@')`;
    const rights = (await db.query(
      `SELECT '*' AS place FROM information_schema.user_privileges WHERE ${isTheirs} AND privilege_type <> 'USAGE'
       UNION SELECT table_schema FROM information_schema.schema_privileges WHERE ${isTheirs}
       UNION SELECT table_schema FROM information_schema.table_privileges WHERE ${isTheirs}`,
      Array(6).fill(user),
    )) as { place: string }[];
    const own = [name, auditName, trashName, restoreName].map((schema) => schema.toLowerCase());
    const places = rights.map(({ place }) => place.replaceAll('\\', ''));
    const other = places.find((place) => !own.includes(place.toLowerCase()));
    if (other === undefined) continue;
    const where = other === '*' ? 'for this whole server' : `for the database "${other}"`;
    throw new SchemaError(
      `The login "${user}" already exists ${where}. ` +
        'Choose other names for DB_USER, DB_MIGRATOR_USER and DB_MAINTENANCE_USER',
    );
  }
}
