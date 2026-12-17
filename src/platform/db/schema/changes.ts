import { formatCreateTable } from './sql-text.js';

/** One difference between the code and the database. `table` is the quoted name as used in SQL. */
export type SchemaChange =
  | { kind: 'create-table'; table: string; sql: string }
  | { kind: 'add-column' | 'modify-column'; table: string; column: string; definition: string; sql: string }
  | { kind: 'drop-column'; table: string; column: string; sql: string }
  | { kind: 'add-index'; table: string; name: string; unique: boolean; columns: string; sql: string }
  | { kind: 'drop-index' | 'add-foreign-key' | 'drop-foreign-key'; table: string; name: string; sql: string }
  | { kind: 'other'; sql: string };

const T = '((?:`[^`]+`\\.)?`[^`]+`)';
const N = '`([^`]+)`';
const rule = (pattern: string, build: (parts: string[], sql: string) => SchemaChange) => ({
  pattern: new RegExp(`^${pattern}$`, 's'),
  build,
});

/** For every text column that doesn't ask for another one. */
export const COLLATION = 'utf8mb4_0900_ai_ci';
const CHARSET = `DEFAULT CHARSET=utf8mb4 COLLATE=${COLLATION}`;

export const modifyColumn = (table: string, column: string, definition: string): SchemaChange => ({
  kind: 'modify-column',
  table,
  column,
  definition,
  sql: `ALTER TABLE ${table} MODIFY COLUMN \`${column}\` ${definition}`,
});

const addIndex = (table: string, name: string, unique: string | undefined, columns: string, sql: string) =>
  ({ kind: 'add-index', table, name, unique: unique !== undefined, columns, sql }) as const;

// Order matters: the plain "ADD column" rule would also match the indexes and constraints above it.
const RULES = [
  rule(`CREATE TABLE ${T} \\(.*\\) ENGINE=InnoDB`, ([table = ''], sql) => ({
    kind: 'create-table',
    table,
    // Without this a server with an old default character set would lose ñ and emoji.
    sql: `${formatCreateTable(sql)} ${CHARSET}`,
  })),
  rule(`ALTER TABLE ${T} ADD CONSTRAINT ${N} FOREIGN KEY .*`, ([table = '', name = ''], sql) => ({
    kind: 'add-foreign-key',
    table,
    name,
    sql,
  })),
  rule(`ALTER TABLE ${T} DROP FOREIGN KEY ${N}`, ([table = '', name = ''], sql) => ({
    kind: 'drop-foreign-key',
    table,
    name,
    sql,
  })),
  rule(`ALTER TABLE ${T} ADD (UNIQUE )?INDEX ${N} \\((.*)\\)`, ([table = '', unique, name = '', columns = ''], sql) =>
    addIndex(table, name, unique, columns, sql),
  ),
  rule(`CREATE (UNIQUE )?INDEX ${N} ON ${T} \\((.*)\\)`, ([unique, name = '', table = '', columns = ''], sql) =>
    addIndex(table, name, unique, columns, sql),
  ),
  rule(`DROP INDEX ${N} ON ${T}`, ([name = '', table = ''], sql) => ({ kind: 'drop-index', table, name, sql })),
  rule(`ALTER TABLE ${T} DROP COLUMN ${N}`, ([table = '', column = ''], sql) => ({
    kind: 'drop-column',
    table,
    column,
    sql,
  })),
  rule(`ALTER TABLE ${T} ADD ${N} (.*)`, ([table = '', column = '', definition = ''], sql) => ({
    kind: 'add-column',
    table,
    column,
    definition,
    sql,
  })),
  rule(`ALTER TABLE ${T} CHANGE ${N} \`\\2\` (.*)`, ([table = '', column = '', definition = '']) =>
    modifyColumn(table, column, definition),
  ),
];

/** Recognises TypeORM's statements. One it doesn't know becomes `other`, which always needs a yes. */
export function parseStatement(statement: string): SchemaChange {
  const sql = statement.replace(/CHARACTER SET "(\w+)"/g, 'CHARACTER SET $1').replace(/COLLATE "(\w+)"/g, 'COLLATE $1');
  for (const { pattern, build } of RULES) {
    const match = pattern.exec(sql);
    if (match) return build(match.slice(1), sql);
  }
  return { kind: 'other', sql };
}

export interface ExistingIndex {
  unique: boolean;
  columns: string;
}

/**
 * Parses TypeORM's statements and removes its dangerous habit: to resize a column it drops the
 * column and adds it again, which erases the data. That pair becomes one change in place.
 */
export function parseChanges(
  statements: string[],
  existingIndex: (table: string, name: string) => ExistingIndex | undefined = () => undefined,
): SchemaChange[] {
  const changes = statements.map(parseStatement);
  const skip = new Set<SchemaChange>();
  const result = changes.map((change, position): SchemaChange => {
    if (change.kind === 'add-column') {
      const dropped = changes
        .slice(0, position)
        .find(
          (other) => other.kind === 'drop-column' && other.table === change.table && other.column === change.column,
        );
      if (!dropped) return change;
      skip.add(dropped);
      return modifyColumn(change.table, change.column, change.definition);
    }
    if (change.kind === 'add-index') {
      // Indexes of a resized column are dropped and added again too. MySQL keeps them by itself.
      const dropped = changes
        .slice(0, position)
        .find((other) => other.kind === 'drop-index' && other.table === change.table && other.name === change.name);
      const existing = dropped && existingIndex(change.table, change.name);
      if (dropped && existing?.unique === change.unique && existing.columns === change.columns) {
        skip.add(dropped).add(change);
      }
    }
    return change;
  });
  return result
    .filter((change, position) => !skip.has(change) && !skip.has(changes[position] ?? change))
    .flatMap((change) =>
      // MySQL made an index for this link by itself, and leaves it behind.
      change.kind === 'drop-foreign-key' && existingIndex(change.table, change.name)
        ? [change, { ...change, kind: 'drop-index' as const, sql: `DROP INDEX \`${change.name}\` ON ${change.table}` }]
        : [change],
    );
}

/** `items` for both `` `items` `` and `` `{{audit}}`.`items` ``. */
export const tableLabel = (table: string): string => table.replace(/^`[^`]+`\.(?=`)/, '').replaceAll('`', '');

export interface ColumnDefinition {
  /** Lower case and without arguments, for example `varchar`. */
  type: string;
  args: string[];
  unsigned: boolean;
  nullable: boolean;
  /** True when MySQL can fill the column by itself. */
  hasDefault: boolean;
}

/** Understands the part after the column name, for example `varchar(20) NOT NULL DEFAULT 'a'`. */
export function parseDefinition(definition: string): ColumnDefinition {
  const match = /^(\w+)\s*(?:\(((?:'(?:[^']|'')*'|[^')])*)\))?(.*)$/s.exec(definition.trim());
  const rest = (match?.[3] ?? '').replace(/'(?:[^'\\]|''|\\.)*'/gs, "''");
  return {
    type: (match?.[1] ?? '').toLowerCase(),
    args:
      match?.[2] === undefined
        ? []
        : [...match[2].matchAll(/'((?:[^']|'')*)'|[^,\s]+/g)].map((arg) => arg[1] ?? arg[0]),
    unsigned: /\bunsigned\b/i.test(rest),
    nullable: !/\bNOT NULL\b/i.test(rest),
    hasDefault: /\b(DEFAULT|AUTO_INCREMENT|AS)\b/i.test(rest),
  };
}

export const collationOf = (definition: string): string => /\bCOLLATE (\w+)/.exec(definition)?.[1] ?? COLLATION;

export const typeText = ({ type, args, unsigned }: ColumnDefinition): string =>
  `${type}${args.length > 0 ? `(${args.join(', ')})` : ''}${unsigned ? ' unsigned' : ''}`;
