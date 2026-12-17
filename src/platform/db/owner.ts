import { escapeId } from 'mysql2';
import type { AppConfig } from '../config/config.js';
import { dbErrorCode } from './data-source.js';
import { SchemaError } from './schema/error.js';

/** Runs one statement and gives its rows, like a DataSource. */
export interface RunsSql {
  query(sql: string, values?: unknown[]): Promise<unknown>;
}

export const OWNER_TABLE = 'database_owner';
const tableIn = ({ db }: AppConfig) => escapeId(`${db.auditName}.${OWNER_TABLE}`);
const nameOf = ({ app }: AppConfig) => `${app.name}:${app.env}`;

/**
 * Stops when this database belongs to another project or environment, for example because its settings were
 * copied. Otherwise the two would change each other's tables and read each other's data.
 */
export async function checkOwner(db: RunsSql, config: AppConfig): Promise<void> {
  const rows = await db.query(`SELECT name FROM ${tableIn(config)}`).catch((error: unknown) => {
    if (dbErrorCode(error) === 'ER_NO_SUCH_TABLE') return [];
    throw error;
  });
  const [owner] = rows as { name: string }[];
  const wanted = nameOf(config);
  if (!owner || owner.name === wanted) return;
  throw new SchemaError(
    `The database "${config.db.name}" on ${config.db.host} belongs to "${owner.name}", and these settings are for "${wanted}". ` +
      'Check DB_HOST, DB_NAME, APP_NAME and APP_ENV',
  );
}

/** Writes down whose database this is, unless that is already known. */
export async function claimDatabase(db: RunsSql, config: AppConfig): Promise<void> {
  const table = tableIn(config);
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${table} (id tinyint NOT NULL PRIMARY KEY, name varchar(100) NOT NULL)
     ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  );
  await db.query(`INSERT IGNORE INTO ${table} (id, name) VALUES (1, ?)`, [nameOf(config)]);
  await checkOwner(db, config);
}
