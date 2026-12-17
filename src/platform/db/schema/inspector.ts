import { escape, escapeId } from 'mysql2';
import type { DataSource } from 'typeorm';
import type { AppConfig } from '../../config/config.js';
import { type ColumnDefinition, type ExistingIndex, parseDefinition, tableLabel } from './changes.js';

/** Schema names differ per server, so SQL files use these placeholders instead. */
export const AUDIT = '{{audit}}';
export const TRASH = '{{trash}}';
export const STAMP = '{{stamp}}';

export const hideNames = (sql: string, db: AppConfig['db']): string =>
  sql.replaceAll(`\`${db.auditName}\`.`, `\`${AUDIT}\`.`);

export const fillNames = (sql: string, db: AppConfig['db'], now: Date): string =>
  sql.replaceAll(AUDIT, db.auditName).replaceAll(TRASH, db.trashName).replaceAll(STAMP, stampOf(now));

/** `20261216_093000`, in UTC. */
export const stampOf = (now: Date): string => now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');

export interface ExistingColumn extends ColumnDefinition {
  /** How text is compared, such as `ascii_bin`. Null for everything that isn't text. */
  collation: string | null;
  /** Everything after the name, as it is now or with something else in its place. */
  describe(change?: { nullable?: boolean; collation?: string }): string;
}

/** Answers questions about what is really in the database. Tables are named as in the SQL files. */
export class SchemaInspector {
  constructor(
    private readonly db: DataSource,
    private readonly names: AppConfig['db'],
  ) {}

  async tables(): Promise<string[]> {
    const rows = await this.read<{ schemaName: string; tableName: string }>(
      `SELECT table_schema AS schemaName, table_name AS tableName FROM information_schema.tables
       WHERE table_schema IN (?, ?) AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [this.names.name, this.names.auditName],
    );
    return rows.map(({ schemaName, tableName }) =>
      schemaName === this.names.auditName ? `\`${AUDIT}\`.\`${tableName}\`` : `\`${tableName}\``,
    );
  }

  async columns(table: string): Promise<Map<string, ExistingColumn>> {
    const rows = await this.read<ColumnRow>(
      `SELECT column_name AS name, column_type AS type, is_nullable AS nullable, column_default AS defaultValue,
              extra, column_comment AS comment, collation_name AS collation
       FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position`,
      this.locate(table),
    );
    return new Map(
      rows.map((row) => {
        const column: ExistingColumn = {
          ...parseDefinition(row.type),
          nullable: row.nullable === 'YES',
          hasDefault: row.defaultValue !== null || /auto_increment|generated/i.test(row.extra),
          collation: row.collation,
          describe: (change = {}) => describeColumn({ ...row, ...change }, change.nullable ?? row.nullable === 'YES'),
        };
        return [row.name, column];
      }),
    );
  }

  async indexes(): Promise<(table: string, name: string) => ExistingIndex | undefined> {
    const rows = await this.read<{
      schemaName: string;
      tableName: string;
      name: string;
      nonUnique: number;
      cols: string;
    }>(
      `SELECT table_schema AS schemaName, table_name AS tableName, index_name AS name, MAX(non_unique) AS nonUnique,
              GROUP_CONCAT(CONCAT('\`', column_name, '\`') ORDER BY seq_in_index SEPARATOR ', ') AS cols
       FROM information_schema.statistics WHERE table_schema IN (?, ?)
       GROUP BY table_schema, table_name, index_name`,
      [this.names.name, this.names.auditName],
    );
    const found = new Map(
      rows.map((row) => [
        `${row.schemaName}.${row.tableName}.${row.name}`,
        { unique: Number(row.nonUnique) === 0, columns: row.cols },
      ]),
    );
    return (table, name) => found.get([...this.locate(table), name].join('.'));
  }

  async primaryKey(table: string): Promise<string[]> {
    const rows = await this.read<{ name: string }>(
      `SELECT column_name AS name FROM information_schema.key_column_usage
       WHERE table_schema = ? AND table_name = ? AND constraint_name = 'PRIMARY' ORDER BY ordinal_position`,
      this.locate(table),
    );
    return rows.map((row) => row.name);
  }

  /** Names of this table's own foreign keys. */
  async foreignKeys(table: string): Promise<string[]> {
    const rows = await this.read<{ name: string }>(
      `SELECT constraint_name AS name FROM information_schema.referential_constraints
       WHERE constraint_schema = ? AND table_name = ?`,
      this.locate(table),
    );
    return rows.map((row) => row.name);
  }

  /** Other tables with a foreign key to this one. */
  async referencedBy(table: string): Promise<string[]> {
    const [schema, name] = this.locate(table);
    const rows = await this.read<{ name: string }>(
      `SELECT DISTINCT table_name AS name FROM information_schema.referential_constraints
       WHERE unique_constraint_schema = ? AND referenced_table_name = ? AND table_name <> ?`,
      [schema, name, name],
    );
    return rows.map((row) => row.name);
  }

  async count(table: string, condition = 'TRUE'): Promise<number> {
    const path = escapeId(this.locate(table).join('.'));
    const [row] = await this.read<{ total: number }>(`SELECT COUNT(*) AS total FROM ${path} WHERE ${condition}`);
    return Number(row?.total ?? 0);
  }

  /** How many different values appear more than once, which a unique index would refuse. */
  async duplicates(table: string, columns: string): Promise<number> {
    const path = escapeId(this.locate(table).join('.'));
    const filled = columns.split(', ').map((column) => `${column} IS NOT NULL`);
    const [row] = await this.read<{ total: number }>(
      `SELECT COUNT(*) AS total FROM (SELECT 1 FROM ${path} WHERE ${filled.join(' AND ')}
       GROUP BY ${columns} HAVING COUNT(*) > 1) AS repeated`,
    );
    return Number(row?.total ?? 0);
  }

  private locate(table: string): [schema: string, table: string] {
    return [table.startsWith(`\`${AUDIT}\``) ? this.names.auditName : this.names.name, tableLabel(table)];
  }

  private read<Row>(sql: string, values: unknown[] = []): Promise<Row[]> {
    return this.db.query<Row[]>(sql, values);
  }
}

interface ColumnRow extends Record<'name' | 'type' | 'extra' | 'comment', string> {
  nullable: 'YES' | 'NO';
  defaultValue: string | null;
  collation: string | null;
}

function describeColumn(row: Omit<ColumnRow, 'nullable'>, nullable: boolean): string {
  const { type, collation, comment, defaultValue, extra } = row;
  // Functions such as CURRENT_TIMESTAMP(3) are marked, all others are plain values.
  const fallback = defaultValue !== null && (/DEFAULT_GENERATED/i.test(extra) ? defaultValue : escape(defaultValue));
  return [
    type,
    collation && `CHARACTER SET ${collation.split('_')[0]} COLLATE ${collation}`,
    comment && `COMMENT ${escape(comment)}`,
    nullable ? 'NULL' : 'NOT NULL',
    fallback && `DEFAULT ${fallback}`,
  ]
    .filter(Boolean)
    .join(' ');
}
