import { escapeId } from 'mysql2';
import type { DataSource } from 'typeorm';
import type { AppConfig } from '../../config/config.js';
import { sha256Hex } from '../../crypto.js';
import { tableLabel } from './changes.js';
import { type SchemaInspector, STAMP, TRASH } from './inspector.js';

/** MySQL allows 64 characters, and the stamp with its underscore needs 16. */
function trashPath(label: string): string {
  const short = label.length <= 48 ? label : `${label.slice(0, 39)}_${sha256Hex(label).slice(0, 8)}`;
  return `\`${TRASH}\`.\`${STAMP}_${short}\``;
}

/** Copies the column with its record IDs to the trash schema, then removes it. */
export async function deleteColumnSql(table: string, column: string, inspector: SchemaInspector): Promise<string[]> {
  const key = (await inspector.primaryKey(table)).map((name) => `\`${name}\``).join(', ');
  const copy =
    `CREATE TABLE ${trashPath(`${tableLabel(table)}__${column}`)}${key ? ` (PRIMARY KEY (${key}))` : ''} AS ` +
    `SELECT ${key ? `${key}, ` : ''}\`${column}\` FROM ${table} WHERE \`${column}\` IS NOT NULL`;
  return [copy, `ALTER TABLE ${table} DROP COLUMN \`${column}\``];
}

/** Moves the whole table to the trash schema. Its links to other tables go first, or they would block those. */
export async function deleteTableSql(table: string, inspector: SchemaInspector): Promise<string[]> {
  const keys = await inspector.foreignKeys(table);
  return [
    ...keys.map((name) => `ALTER TABLE ${table} DROP FOREIGN KEY \`${name}\``),
    `RENAME TABLE ${table} TO ${trashPath(tableLabel(table))}`,
  ];
}

/** Deletes trash older than the retention period for good. Needs the maintenance login. */
export async function purgeTrash(db: DataSource, config: AppConfig, now = new Date()): Promise<string[]> {
  const rows = await db.query<{ name: string }[]>(
    'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name',
    [config.db.trashName],
  );
  const oldest = now.getTime() - config.retention.trashDays * 86_400_000;
  const expired = rows.map((row) => row.name).filter((name) => (stampTime(name) ?? Infinity) < oldest);
  for (const name of expired) await db.query(`DROP TABLE ${escapeId(`${config.db.trashName}.${name}`)}`);
  return expired;
}

/** Reads the time from `20261216_093000_items`. Tables with another name are never purged. */
function stampTime(name: string): number | undefined {
  const match = /^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)_/.exec(name);
  if (!match) return undefined;
  const [year = 0, month = 1, day, hour, minute, second] = match.slice(1).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}
