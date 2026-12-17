import { escapeId } from 'mysql2';
import type { DataSource } from 'typeorm';
import { UUID } from './columns.js';

export interface PlacedColumn {
  /** Both are quoted, ready for SQL. */
  table: string;
  column: string;
}

/**
 * Columns with IDs that the code doesn't know: kept after the code stopped using them, or moved to the trash by
 * db:sync. Finds only what the login of `db` may read, and only the maintenance login can read the trash.
 */
export async function unknownIdColumns(
  db: DataSource,
  { name: schema, trashName }: { name: string; trashName: string },
): Promise<PlacedColumn[]> {
  const known = new Set(
    db.entityMetadatas.flatMap(({ tableName, columns }) =>
      columns.map(({ databaseName }) => `${schema}.${tableName}.${databaseName}`),
    ),
  );
  const found = await db.query<{ place: string; name: string; column: string }[]>(
    `SELECT table_schema AS place, table_name AS name, column_name AS \`column\` FROM information_schema.columns
     WHERE table_schema IN (?, ?) AND data_type = ? AND character_maximum_length = ? ORDER BY 1, 2, 3`,
    [schema, trashName, UUID.type, UUID.length],
  );
  return found
    .filter(({ place, name, column }) => !known.has(`${place}.${name}.${column}`))
    .map(({ place, name, column }) => ({ table: escapeId(`${place}.${name}`), column: escapeId(column) }));
}
