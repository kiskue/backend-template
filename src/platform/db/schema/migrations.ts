import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataSource, QueryRunner } from 'typeorm';
import type { Prompter } from '../../cli/prompt.js';
import type { AppConfig } from '../../config/config.js';
import { dbErrorCode } from '../data-source.js';
import { claimDatabase, OWNER_TABLE } from '../owner.js';
import { SchemaError } from './error.js';
import { AUDIT, fillNames, STAMP } from './inspector.js';
import { findDeletions, isDataChange, ROWS, splitSql, VALUES } from './sql-text.js';

export { SchemaError };

export interface MigrationFile {
  name: string;
  checksum: string;
  statements: string[];
  /** What the file removes or announces, such as `items.nickname`. */
  deletions: string[];
}

const NAME = /^\d{14}_[a-z0-9-]+\.sql$/;
const DECLARED = /^--\s*deletes:\s*(.+)$/gim;

export function parseMigration(name: string, text: string): MigrationFile {
  // Windows checkouts may use other line endings. That must not look like a change.
  const normalized = text.replaceAll('\r\n', '\n').trim();
  try {
    const statements = splitSql(normalized);
    const deletions = [...new Set(statements.flatMap(findDeletions))].sort();
    const declared = [...normalized.matchAll(DECLARED)].flatMap((match) =>
      (match[1] ?? '').split(',').map((item) => item.trim()),
    );
    const hidden = deletions.filter((item) => !declared.includes(item));
    if (hidden.length > 0) {
      throw new Error(
        `it removes ${hidden.join(', ')}. Add this line at the top: "-- deletes: ${deletions.join(', ')}"`,
      );
    }
    // Not everything can be seen in the SQL, such as a column that will have fewer digits. Then only its name says it.
    const all = [...new Set([...deletions, ...declared.filter(Boolean)])].sort();
    return { name, checksum: createHash('sha256').update(normalized).digest('hex'), statements, deletions: all };
  } catch (error) {
    throw new SchemaError(`${name}: ${(error as Error).message}`);
  }
}

export async function readMigrations(directory: string): Promise<MigrationFile[]> {
  if (!existsSync(directory)) return [];
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  const wrong = names.find((name) => !NAME.test(name));
  if (wrong) throw new SchemaError(`${wrong}: name it like 20261216093000_add-invoices.sql`);
  return Promise.all(names.map(async (name) => parseMigration(name, await readFile(join(directory, name), 'utf8'))));
}

interface HistoryRow {
  name: string;
  checksum: string;
  done: number;
  finishedAt: Date | null;
  error: string | null;
}

export interface MigrateOptions {
  /** Connected with the migrator login. */
  db: DataSource;
  config: AppConfig;
  directory: string;
  prompter: Prompter;
  print: (line: string) => void;
  appliedBy: string;
  /** Deletions that were already agreed to, by exact name. */
  deletes?: string[];
  /** Accepts everything the files declare. For dev and staging deploys, never for production. */
  acceptDeclared?: boolean;
  lockSeconds?: number;
}

export interface MigrationStatus {
  applied: string[];
  pending: MigrationFile[];
}

const HISTORY_TABLE = 'schema_migrations';
const HISTORY = `\`${AUDIT}\`.\`${HISTORY_TABLE}\``;
/** Tables in the audit schema that are only for these tools, so no entity describes them. */
export const OWN_TABLES = [HISTORY_TABLE, OWNER_TABLE];

const CREATE_HISTORY = `CREATE TABLE IF NOT EXISTS ${HISTORY} (
  name varchar(150) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  checksum char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  statements int NOT NULL,
  done int NOT NULL DEFAULT 0,
  startedAt datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finishedAt datetime(3) NULL,
  appliedBy varchar(200) NOT NULL,
  error text NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;

/** What MySQL says when a statement was already carried out. */
const ALREADY_DONE = new Set([
  'ER_TABLE_EXISTS_ERROR',
  'ER_DUP_FIELDNAME',
  'ER_DUP_KEYNAME',
  'ER_FK_DUP_NAME',
  'ER_CANT_DROP_FIELD_OR_KEY',
  'ER_BAD_TABLE_ERROR',
  'ER_NO_SUCH_TABLE',
  'ER_BAD_FIELD_ERROR',
]);

export async function migrationStatus(
  options: Pick<MigrateOptions, 'db' | 'config' | 'directory'>,
): Promise<MigrationStatus> {
  const { db, config, directory } = options;
  await claimDatabase(db, config);
  await db.query(fillNames(CREATE_HISTORY, config.db, new Date()));
  const rows = await db.query<HistoryRow[]>(fillNames(`SELECT * FROM ${HISTORY} ORDER BY name`, config.db, new Date()));
  const history = new Map(rows.map((row) => [row.name, row]));
  const files = await readMigrations(directory);
  for (const file of files) {
    const row = history.get(file.name);
    if (row && row.checksum !== file.checksum) {
      throw new SchemaError(`${file.name} was changed after it ran here. Undo that change and add a new file instead`);
    }
  }
  return {
    applied: rows.filter((row) => row.finishedAt).map((row) => row.name),
    pending: files.filter((file) => !history.get(file.name)?.finishedAt),
  };
}

/** Runs every file that hasn't run on this database yet, in order. Safe to run again after a failure. */
export async function runMigrations(options: MigrateOptions): Promise<string[]> {
  const { db, config, print } = options;
  const runner = db.createQueryRunner();
  const lock = `${config.db.name}:migrations`;
  try {
    const [row] = (await runner.query('SELECT GET_LOCK(?, ?) AS locked', [lock, options.lockSeconds ?? 120])) as [
      { locked: number | null },
    ];
    if (Number(row.locked) !== 1)
      throw new SchemaError('Another migration is still running. Try again when it is done');
    const { pending } = await migrationStatus(options);
    await confirmDeletions(pending, options);
    // A change that waits for a busy table makes every other query on it wait too, so give up early.
    await runner.query('SET SESSION lock_wait_timeout = 15');
    const now = oneSecondApart();
    for (const file of pending) {
      print(`Running ${file.name}`);
      await runFile(runner, file, options, now);
    }
    return pending.map((file) => file.name);
  } finally {
    await runner.query('SELECT RELEASE_LOCK(?)', [lock]).catch(() => undefined);
    await runner.release();
  }
}

/** Tables in the trash have the time in their name. The same column can go there twice in one run, for example in CI. */
function oneSecondApart(): () => Date {
  let last = 0;
  return () => new Date((last = Math.max(Date.now(), last + 1000)));
}

/** In words, what is lost with a name from `findDeletions`. */
function lossOf(name: string): string {
  if (name.endsWith(VALUES)) return `rounds or cuts values of ${name.slice(0, -VALUES.length)}`;
  return name.endsWith(ROWS) ? `deletes rows of ${name.slice(0, -ROWS.length)}` : `removes ${name}`;
}

async function confirmDeletions(pending: MigrationFile[], options: MigrateOptions): Promise<void> {
  const { prompter, config, deletes = [], acceptDeclared } = options;
  if (acceptDeclared && config.production) {
    throw new SchemaError('On production every deletion must be confirmed by name');
  }
  if (acceptDeclared) return;
  const refused: string[] = [];
  for (const file of pending) {
    for (const name of file.deletions) {
      if (deletes.includes(name)) continue;
      const question = `${file.name} ${lossOf(name)}. Type ${name} to allow it, or press Enter to stop:`;
      if (!prompter.interactive || !(await prompter.typeName(question, name))) refused.push(name);
    }
  }
  if (refused.length === 0) return;
  throw new SchemaError(
    `Nothing was changed. These deletions were not confirmed: ${refused.join(', ')}\n` +
      `To allow them, add ${refused.map((name) => `--delete ${name}`).join(' ')}`,
  );
}

async function runFile(
  runner: QueryRunner,
  file: MigrationFile,
  { config, appliedBy }: MigrateOptions,
  now: () => Date,
): Promise<void> {
  const query = (sql: string, values: unknown[] = []) =>
    runner.query(fillNames(sql, config.db, sql.includes(STAMP) ? now() : new Date()), values) as Promise<unknown>;
  const [previous] = (await query(`SELECT * FROM ${HISTORY} WHERE name = ?`, [file.name])) as HistoryRow[];
  if (!previous) {
    await query(`INSERT INTO ${HISTORY} (name, checksum, statements, appliedBy) VALUES (?, ?, ?, ?)`, [
      file.name,
      file.checksum,
      file.statements.length,
      appliedBy.slice(0, 200),
    ]);
  }
  // MySQL saves each table change at once, so progress is recorded after every statement. If the
  // process died between a statement and its record, the statement reports that it is already done.
  const wasCutOff = previous !== undefined && previous.error === null;
  const start = previous?.done ?? 0;
  await query(`UPDATE ${HISTORY} SET error = NULL WHERE name = ?`, [file.name]);
  for (let index = start; index < file.statements.length; index += 1) {
    const statement = file.statements[index] ?? '';
    const record = () => query(`UPDATE ${HISTORY} SET done = ? WHERE name = ?`, [index + 1, file.name]);
    // Saved together with its record, because nothing tells later whether rows were already changed.
    const changesRows = isDataChange(statement);
    try {
      if (changesRows) {
        await together(runner, () => query(statement).then(record));
        continue;
      }
      await query(statement);
    } catch (error) {
      const done = !changesRows && wasCutOff && index === start && ALREADY_DONE.has(dbErrorCode(error) ?? '');
      if (!done) {
        const message = (error as Error).message;
        const save = `UPDATE ${HISTORY} SET error = ? WHERE name = ?`;
        await query(save, [message.slice(0, 2000), file.name]).catch(() => undefined);
        throw new StatementError(file.name, index, file.statements.length, statement, message);
      }
    }
    await record();
  }
  await query(`UPDATE ${HISTORY} SET finishedAt = CURRENT_TIMESTAMP(3) WHERE name = ?`, [file.name]);
}

async function together(runner: QueryRunner, work: () => Promise<unknown>): Promise<void> {
  await runner.startTransaction();
  try {
    await work();
    await runner.commitTransaction();
  } catch (error) {
    // Without a connection MySQL does this by itself.
    await runner.rollbackTransaction().catch(() => undefined);
    throw error;
  }
}

export class StatementError extends SchemaError {
  constructor(
    readonly file: string,
    /** How many statements of the file did run. */
    readonly done: number,
    total: number,
    statement: string,
    reason: string,
  ) {
    super(
      `${file}: statement ${done + 1} of ${total} failed: ${reason}\n  ${statement.slice(0, 300)}\n` +
        'The statements before it are saved. Fix the cause and run the command again to continue from here',
    );
  }
}

/** Keeps the record of a file that db:sync shortened to the statements that worked. */
export async function closeShortened(
  db: DataSource,
  config: AppConfig,
  file: MigrationFile | null,
  name: string,
): Promise<void> {
  const run = (sql: string, values: unknown[]) => db.query(fillNames(sql, config.db, new Date()), values);
  if (!file) {
    await run(`DELETE FROM ${HISTORY} WHERE name = ?`, [name]);
    return;
  }
  await run(
    `UPDATE ${HISTORY} SET checksum = ?, statements = ?, error = NULL, finishedAt = CURRENT_TIMESTAMP(3) WHERE name = ?`,
    [file.checksum, file.statements.length, name],
  );
}
