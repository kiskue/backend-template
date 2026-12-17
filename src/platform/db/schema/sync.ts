import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataSource, EntityMetadata } from 'typeorm';
import {
  COLLATION,
  collationOf,
  modifyColumn,
  parseChanges,
  parseDefinition,
  type SchemaChange,
  tableLabel,
  typeText,
} from './changes.js';
import { AUDIT, hideNames, SchemaInspector } from './inspector.js';
import {
  closeShortened,
  type MigrateOptions,
  type MigrationFile,
  OWN_TABLES,
  parseMigration,
  runMigrations,
  SchemaError,
  StatementError,
} from './migrations.js';
import { assess, holdsEveryValue, type Risk } from './risk.js';
import { findDeletions, VALUES } from './sql-text.js';
import { deleteColumnSql, deleteTableSql } from './trash.js';

export interface SyncOptions extends MigrateOptions {
  /** Short name for the SQL file. Made from the changes when left out. */
  name?: string;
  /** Renames that were already agreed to: `items.nickname=displayName` or `items=products`. */
  renames?: string[];
  /** Agrees to changes that need a yes. Never to deletions. */
  yes?: boolean;
  now?: () => Date;
}

export interface SyncResult {
  files: string[];
  /** Tables and columns that the code no longer uses but that were not deleted. */
  kept: string[];
}

export interface SchemaDifference {
  /** Without these the code doesn't work. */
  missing: string[];
  /** Left over from older versions. Harmless until someone deletes them. */
  unused: string[];
}

type ColumnDrop = Extract<SchemaChange, { kind: 'drop-column' }>;
type ColumnAdd = Extract<SchemaChange, { kind: 'add-column' | 'modify-column' }>;
type Indexes = Awaited<ReturnType<SchemaInspector['indexes']>>;

/** Renames keep the data, but there is no moment at which both versions of the code work. */
const RENAME = 'Its data is kept, but the version that runs on a server fails until the new one is live';

/** Compares the code with the database and changes nothing. */
export async function compareSchema(options: Pick<SyncOptions, 'db' | 'config'>): Promise<SchemaDifference> {
  const inspector = new SchemaInspector(options.db, options.config.db);
  const { changes, unusedTables } = await readChanges(options, inspector);
  const drops = changes.filter((change) => change.kind === 'drop-column');
  const blocking = await Promise.all(drops.map((drop) => relaxed(drop, inspector)));
  return {
    missing: [
      ...changes.filter((change) => change.kind !== 'drop-column').map(describeChange),
      ...blocking.filter((change) => change !== undefined).map(describeChange),
    ],
    unused: [...drops.map((drop) => `${tableLabel(drop.table)}.${drop.column}`), ...unusedTables.map(tableLabel)],
  };
}

/**
 * Makes the local database match the code. Every change is saved as an SQL file that the other
 * environments run with db:migrate. Nothing is deleted unless someone types its name.
 */
export async function syncDatabase(options: SyncOptions): Promise<SyncResult> {
  const { db, config, print } = options;
  if (config.deployed) {
    throw new SchemaError(
      'On a server db:sync only compares (--check). Run it on your PC and deploy the SQL file it makes',
    );
  }
  const inspector = new SchemaInspector(db, config.db);
  // Files from teammates go first, or their changes would be found again as differences.
  await runMigrations(options);

  const files: string[] = [];
  for (const [from, to] of await chooseTableRenames(options, inspector)) {
    const sql = `RENAME TABLE ${from} TO ${to}`;
    files.push(await saveAndRun(options, `rename-${tableLabel(from)}`, [sql], [tableLabel(from)]));
  }

  const { changes, unusedTables } = await readChanges(options, inspector);
  if (changes.length === 0 && unusedTables.length === 0) {
    print(files.length > 0 ? 'Done. The database matches the code' : 'The database already matches the code');
    return { files, kept: [] };
  }
  print(`Differences between the code and the database "${config.db.name}":`);
  for (const change of changes) print(`  - ${describeChange(change)}`);
  for (const table of unusedTables) print(`  - table ${tableLabel(table)} is no longer in the code`);

  const renamed = await chooseColumnRenames(changes, options, inspector);
  const agreed = [...renamed].map(([add, drop]) => `${tableLabel(add.table)}.${drop.column}`);
  const drops = changes.filter((change) => change.kind === 'drop-column' && ![...renamed.values()].includes(change));
  const others = changes.filter((change) => change.kind !== 'drop-column');

  const risks = await Promise.all(
    others.map((change) => {
      const more = { renamedFrom: renamed.get(change as ColumnAdd)?.column, isLink: isLink(change, others) };
      return assess(change, inspector, more);
    }),
  );
  stopIfBlocked(risks);
  await confirmRisks(risks, options);
  agreed.push(...risks.flatMap((risk) => (risk.level === 'confirm' && risk.changes ? [risk.changes] : [])));

  const kept: string[] = [];
  const deleteTables: string[] = [];
  for (const table of await chooseTableDeletions(unusedTables, options, inspector, agreed, kept)) {
    deleteTables.push(...(await deleteTableSql(table, inspector)));
  }
  const columnSql: string[] = [];
  for (const drop of drops as ColumnDrop[]) {
    const name = `${tableLabel(drop.table)}.${drop.column}`;
    const rows = await inspector.count(drop.table, `\`${drop.column}\` IS NOT NULL`);
    if (await agreesToDelete(name, `${count(rows)} with a value`, options)) {
      agreed.push(name);
      columnSql.push(...(await deleteColumnSql(drop.table, drop.column, inspector)));
      continue;
    }
    kept.push(name);
    const optional = await relaxed(drop, inspector);
    if (optional) columnSql.push(optional.sql);
  }

  const statements = [
    ...deleteTables,
    ...others.map((change) => {
      const drop = renamed.get(change as ColumnAdd);
      return drop ? renameColumnSql(change as ColumnAdd, drop.column) : change.sql;
    }),
    ...columnSql,
  ];
  if (kept.length > 0) {
    print(`Kept: ${kept.join(', ')}. Delete them in a later release, when no running version uses them any more`);
  }
  if (statements.length > 0) {
    files.push(await saveAndRun(options, options.name ?? nameFor(others, agreed), statements, agreed));
    const { missing } = await compareSchema(options);
    if (missing.length > 0) {
      throw new SchemaError(
        `The changes ran, but the database still differs from the code:\n  - ${missing.join('\n  - ')}`,
      );
    }
    print(`Done. Commit ${files.map((file) => `migrations/${file}`).join(' and ')} together with your code`);
  }
  return { files, kept };
}

async function readChanges({ db, config }: Pick<SyncOptions, 'db' | 'config'>, inspector: SchemaInspector) {
  refuseUnsupported(db);
  const builder = db.driver.createSchemaBuilder();
  // TypeORM guesses renames without asking. Switched off, so a rename is always a question here.
  Object.assign(builder, { renameColumns: () => Promise.resolve() });
  const { upQueries } = await builder.log();
  const indexes = await inspector.indexes();
  const changes = parseChanges(
    upQueries.map(({ query }) => hideNames(query, config.db)),
    indexes,
  );
  const tables = await inspector.tables();
  const inCode = new Map(
    db.entityMetadatas.map((metadata) => [
      metadata.database === config.db.auditName
        ? `\`${AUDIT}\`.\`${metadata.tableName}\``
        : `\`${metadata.tableName}\``,
      metadata,
    ]),
  );
  for (const table of tables) {
    const metadata = inCode.get(table);
    if (metadata) changes.push(...(await unseenChanges(table, metadata, changes, indexes, inspector)));
  }
  const own = OWN_TABLES.map((name) => `\`${AUDIT}\`.\`${name}\``);
  return { changes, unusedTables: tables.filter((table) => !inCode.has(table) && !own.includes(table)) };
}

/** TypeORM ignores the first on MySQL, and for the second it keeps notes in a table that isn't there. */
function refuseUnsupported({ entityMetadatas }: DataSource): void {
  const found = entityMetadatas.flatMap(({ tableName, checks, columns }) => [
    ...(checks.length > 0 ? [`${tableName} has a @Check`] : []),
    ...columns
      .filter((column) => column.asExpression)
      .map((column) => `${tableName}.${column.propertyPath} is generated`),
  ]);
  if (found.length === 0) return;
  throw new SchemaError(
    `db:sync can't keep the database equal to this code:\n  - ${found.join('\n  - ')}\n` +
      'Check or fill the value in the service instead',
  );
}

/** TypeORM notices neither another way to compare text nor another order of the columns in an index. */
async function unseenChanges(
  table: string,
  metadata: EntityMetadata,
  seen: SchemaChange[],
  indexes: Indexes,
  inspector: SchemaInspector,
): Promise<SchemaChange[]> {
  const others = seen.filter((change) => change.kind !== 'other' && change.table === table);
  const columns = await inspector.columns(table);
  const changes: SchemaChange[] = [];
  for (const { databaseName: name, charset, collation = charset ? undefined : COLLATION } of metadata.columns) {
    const column = columns.get(name);
    if (!column?.collation || !collation || column.collation === collation) continue;
    if (others.some((change) => 'column' in change && change.column === name)) continue;
    changes.push(modifyColumn(table, name, column.describe({ collation })));
  }
  for (const { name, isUnique: unique, columns: parts } of metadata.indices) {
    const index = indexes(table, name);
    const wanted = parts.map(({ databaseName }) => `\`${databaseName}\``).join(', ');
    if (!index || index.columns === wanted) continue;
    if (others.some((change) => 'name' in change && change.name === name)) continue;
    // In one step, because a foreign key can need this index.
    const sql = `ALTER TABLE ${table} DROP INDEX \`${name}\`, ADD ${unique ? 'UNIQUE ' : ''}INDEX \`${name}\` (${wanted})`;
    changes.push({ kind: 'add-index', table, name, unique, columns: wanted, sql });
  }
  return changes;
}

/** A column the code no longer fills must become optional, or new rows can't be added. */
async function relaxed(drop: ColumnDrop, inspector: SchemaInspector): Promise<SchemaChange | undefined> {
  const column = (await inspector.columns(drop.table)).get(drop.column);
  return column && !column.nullable && !column.hasDefault
    ? modifyColumn(drop.table, drop.column, column.describe({ nullable: true }))
    : undefined;
}

/** True when the same step also links this new column to another table. */
const isLink = (change: SchemaChange, all: SchemaChange[]): boolean =>
  change.kind === 'add-column' &&
  all.some(
    (other) =>
      other.kind === 'add-foreign-key' &&
      other.table === change.table &&
      other.sql.includes(`FOREIGN KEY (\`${change.column}\`)`),
  );

// ---- Questions ----

function stopIfBlocked(risks: Risk[]): void {
  const blocked = risks.filter((risk) => risk.level === 'blocked');
  if (blocked.length === 0) return;
  throw new SchemaError(
    `Nothing was changed, because MySQL would refuse this:\n  - ${blocked.map((risk) => risk.reason).join('\n  - ')}\n` +
      'Fix those rows or change the code, then run db:sync again',
  );
}

async function confirmRisks(risks: Risk[], { prompter, yes }: SyncOptions): Promise<void> {
  for (const risk of risks) {
    if (risk.level !== 'confirm' || yes) continue;
    if (!prompter.interactive) throw new SchemaError(`Nothing was changed. ${risk.reason}.\nAdd --yes to agree`);
    if (!(await prompter.confirm(`${risk.reason}. Continue?`))) throw new SchemaError('Stopped. Nothing was changed');
  }
}

async function agreesToDelete(name: string, what: string, { prompter, deletes = [] }: SyncOptions): Promise<boolean> {
  if (deletes.includes(name)) return true;
  if (!prompter.interactive) return false;
  return prompter.typeName(
    `${name} is no longer in the code and has ${what}.\nType ${name} to delete it, or press Enter to keep it:`,
    name,
  );
}

/** Tables that others still point to can't go. Two unused tables that point to each other can. */
async function chooseTableDeletions(
  unused: string[],
  options: SyncOptions,
  inspector: SchemaInspector,
  agreed: string[],
  kept: string[],
): Promise<string[]> {
  const chosen: string[] = [];
  let waiting = unused;
  for (let progress = true; progress;) {
    progress = false;
    const later: string[] = [];
    for (const table of waiting) {
      const users = (await inspector.referencedBy(table)).filter(
        (name) => !chosen.some((item) => tableLabel(item) === name),
      );
      if (users.length > 0) {
        later.push(table);
        continue;
      }
      const name = tableLabel(table);
      if (await agreesToDelete(name, count(await inspector.count(table)), options)) {
        chosen.push(table);
        agreed.push(name);
        progress = true;
      } else kept.push(name);
    }
    waiting = later;
  }
  for (const table of waiting) {
    const users = await inspector.referencedBy(table);
    options.print(`${tableLabel(table)} can't be deleted yet, because ${users.join(', ')} still points to it`);
    kept.push(tableLabel(table));
  }
  return chosen;
}

/** Pairs a new column with the old one it replaces, when someone says it was renamed. */
async function chooseColumnRenames(changes: SchemaChange[], options: SyncOptions, inspector: SchemaInspector) {
  const pairs = new Map<ColumnAdd, ColumnDrop>();
  for (const drop of changes) {
    if (drop.kind !== 'drop-column') continue;
    const old = (await inspector.columns(drop.table)).get(drop.column);
    const candidates = changes.filter(
      (change): change is ColumnAdd =>
        change.kind === 'add-column' &&
        change.table === drop.table &&
        !pairs.has(change) &&
        old !== undefined &&
        holdsEveryValue(old, parseDefinition(change.definition)),
    );
    for (const add of candidates.slice(0, 3)) {
      const table = tableLabel(drop.table);
      const given = options.renames?.includes(`${table}.${drop.column}=${add.column}`);
      const question = `Was ${table}.${drop.column} renamed to ${add.column}? ${RENAME}`;
      if (given || (options.prompter.interactive && (await options.prompter.confirm(question)))) {
        pairs.set(add, drop);
        break;
      }
    }
  }
  return pairs;
}

/** Suggests a table rename when a new table has nearly the same columns as one that is gone. */
async function chooseTableRenames(
  options: SyncOptions,
  inspector: SchemaInspector,
): Promise<[from: string, to: string][]> {
  const { changes, unusedTables } = await readChanges(options, inspector);
  const pairs: [string, string][] = [];
  for (const from of unusedTables) {
    const old = new Set((await inspector.columns(from)).keys());
    for (const change of changes) {
      if (change.kind !== 'create-table' || pairs.some(([, to]) => to === change.table)) continue;
      const columns = [...change.sql.matchAll(/^ {2}`([^`]+)` /gm)].map((match) => match[1] ?? '');
      const shared = columns.filter((column) => old.has(column)).length;
      if (shared / Math.max(old.size, columns.length) < 0.7) continue;
      const [oldName, newName] = [tableLabel(from), tableLabel(change.table)];
      const question = `Was the table ${oldName} renamed to ${newName}? ${RENAME}`;
      const given = options.renames?.includes(`${oldName}=${newName}`);
      if (given || (options.prompter.interactive && (await options.prompter.confirm(question)))) {
        pairs.push([from, change.table]);
        break;
      }
    }
  }
  return pairs;
}

// ---- SQL files ----

const renameColumnSql = (add: ColumnAdd, from: string) =>
  `ALTER TABLE ${add.table} CHANGE COLUMN \`${from}\` \`${add.column}\` ${add.definition}`;

async function saveAndRun(
  options: SyncOptions,
  label: string,
  statements: string[],
  agreed: string[],
): Promise<string> {
  const { db, config, directory } = options;
  const now = (options.now ?? (() => new Date()))();
  await mkdir(directory, { recursive: true });
  const name = `${await nextStamp(directory, now)}_${slug(label)}.sql`;
  const changed = agreed.filter((name) => name.endsWith(VALUES));
  const save = async (content: string[]): Promise<MigrationFile> => {
    const text = toFileText(content, now, changed);
    const file = parseMigration(name, text);
    await writeFile(join(directory, name), text);
    return file;
  };
  await save(statements);
  try {
    await runMigrations({ ...options, deletes: [...(options.deletes ?? []), ...agreed] });
    return name;
  } catch (error) {
    if (!(error instanceof StatementError) || error.file !== name) throw error;
    // Keep exactly what worked, so the file and the database still agree.
    if (error.done === 0) await rm(join(directory, name));
    await closeShortened(db, config, error.done === 0 ? null : await save(statements.slice(0, error.done)), name);
    const outcome =
      error.done === 0 ? 'Nothing was changed' : `${name} keeps the ${error.done} statement(s) that worked`;
    throw new SchemaError(
      `${error.message.split('\n').slice(0, 2).join('\n')}\n${outcome}. Fix the cause and run db:sync again`,
    );
  }
}

function toFileText(statements: string[], now: Date, changed: string[]): string {
  const deletions = [...new Set([...statements.flatMap(findDeletions), ...changed])].sort();
  return [
    `-- Made by db:sync on ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC. Review it like code.`,
    "-- Once this file has run on another database, don't edit it. Make a new change instead.",
    ...(deletions.length > 0 ? [`-- deletes: ${deletions.join(', ')}`] : []),
    '',
    ...statements.map((statement) => `${statement};\n`),
  ].join('\n');
}

async function nextStamp(directory: string, now: Date): Promise<string> {
  const last =
    (await readdir(directory))
      .filter((name) => /^\d{14}_/.test(name))
      .sort()
      .at(-1)
      ?.slice(0, 14) ?? '';
  const stamp = now.toISOString().slice(0, 19).replace(/[-:T]/g, '');
  return stamp > last ? stamp : String(BigInt(last) + 1n);
}

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'change';

function nameFor(changes: SchemaChange[], agreed: string[]): string {
  const tables = (kinds: string[]) => [
    ...new Set(
      changes.flatMap((change) => ('table' in change && kinds.includes(change.kind) ? [tableLabel(change.table)] : [])),
    ),
  ];
  const created = tables(['create-table']);
  if (created.length > 0) return `create ${created.join(' ')}`;
  const changed = tables([
    'add-column',
    'modify-column',
    'add-index',
    'drop-index',
    'add-foreign-key',
    'drop-foreign-key',
  ]);
  return changed.length > 0 ? `change ${changed.join(' ')}` : `delete ${agreed.join(' ')}`;
}

const count = (rows: number) => (rows === 1 ? '1 row' : `${rows.toLocaleString('en')} rows`);

export function describeChange(change: SchemaChange): string {
  if (change.kind === 'other') return change.sql;
  const table = tableLabel(change.table);
  switch (change.kind) {
    case 'create-table':
      return `new table ${table}`;
    case 'add-column':
      return `new column ${table}.${change.column}: ${change.definition}`;
    case 'modify-column': {
      const column = parseDefinition(change.definition);
      const collation = /\bCOLLATE\b/.test(change.definition) ? `, compared as ${collationOf(change.definition)}` : '';
      const required = column.nullable ? 'optional' : 'required';
      return `column ${table}.${change.column} becomes ${typeText(column)}${collation}, ${required}`;
    }
    case 'drop-column':
      return `column ${table}.${change.column} is no longer in the code`;
    case 'add-index':
      return `new ${change.unique ? 'unique ' : ''}index on ${table} (${change.columns.replaceAll('`', '')})`;
    case 'drop-index':
      return `index ${change.name} on ${table} is removed`;
    case 'add-foreign-key':
      return `new link from ${table} (${change.name})`;
    case 'drop-foreign-key':
      return `link ${change.name} from ${table} is removed`;
  }
}
