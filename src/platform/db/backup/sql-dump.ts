import { createHash } from 'node:crypto';
import { type Connection, escape, escapeId } from 'mysql2';
import { OWNER_TABLE } from '../owner.js';
import { BackupError } from './encrypted-file.js';

/** What a table contained, to compare it after a restore. */
export interface TableCheck {
  /** Which of the schemas: 0 for the first one. Their names can differ on another server. */
  schema: number;
  table: string;
  rows: number;
  sha256: string;
}

const NUMBERS = /^(tinyint|smallint|mediumint|int|bigint|decimal|float|double|year)$/;
const TEXTS = /^(char|varchar|tinytext|text|mediumtext|longtext|json|enum|set|date|datetime|timestamp|time)$/;
/** Says whose database it is. A backup can be for another one, such as a new server. */
const NOT_INCLUDED = [OWNER_TABLE];
/** Far below the 64 MB that MySQL accepts in one statement. */
const MAX_STATEMENT = 512 * 1024;
const TABLE = '-- TABLE ';
const END = '-- END';

/**
 * Writes the tables of some schemas as SQL, all as they were at one moment, while the app keeps running. One line
 * is one statement. Only tables: views, triggers and procedures are not included.
 */
export async function* dumpSql(
  connection: Connection,
  schemas: string[],
  onTable: (check: TableCheck) => void,
): AsyncGenerator<string> {
  await readAsOneMoment(connection);
  yield "SET time_zone = '+00:00', sql_mode = 'NO_AUTO_VALUE_ON_ZERO', foreign_key_checks = 0;";
  for (const [index, schema] of schemas.entries()) {
    yield `USE ${name(schema)};`;
    for (const table of await tablesIn(connection, schema)) {
      const sql = `SHOW CREATE TABLE ${name(schema)}.${name(table)}`;
      const [[found]] = (await connection.promise().query(sql)) as unknown as [[Record<'Create Table', string>]];
      yield `${found['Create Table'].replace(/\n\s*/g, ' ')};`;
      const check = { schema: index, table, ...(yield* dumpRows(connection, schema, table)) };
      yield `${TABLE}${JSON.stringify(check)}`;
      onTable(check);
    }
  }
  yield END;
}

/** Runs the lines of a dump. `schemas` are used in place of the ones that were saved. */
export async function loadSql(
  connection: Connection,
  lines: AsyncIterable<string>,
  schemas: string[],
): Promise<TableCheck[]> {
  const checks: TableCheck[] = [];
  let used = 0;
  let complete = false;
  for await (const line of lines) {
    if (line === END) complete = true;
    else if (line.startsWith(TABLE)) checks.push(JSON.parse(line.slice(TABLE.length)) as TableCheck);
    else if (line.startsWith('USE ')) await connection.promise().query(`USE ${name(schemas[used++] ?? '')}`);
    else await connection.promise().query(line);
  }
  if (!complete) throw new BackupError('This backup is incomplete');
  return checks;
}

/** Reads the tables again after loading them, and names the ones that are not exactly as they were. */
export async function compareTables(
  connection: Connection,
  checks: TableCheck[],
  schemas: string[],
): Promise<string[]> {
  const problems: string[] = [];
  for (const { schema, table, rows, sha256 } of checks) {
    const reading = dumpRows(connection, schemas[schema] ?? '', table);
    let step = await reading.next();
    while (!step.done) step = await reading.next();
    const found = step.value;
    if (found.rows !== rows) problems.push(`"${table}" had ${rows} rows and now has ${found.rows}`);
    else if (found.sha256 !== sha256) problems.push(`"${table}" has other contents than before`);
  }
  return problems;
}

async function readAsOneMoment(connection: Connection): Promise<void> {
  const db = connection.promise();
  // The disk may be slower than the database, and then MySQL has to wait for us.
  await db.query("SET time_zone = '+00:00', transaction_isolation = 'REPEATABLE-READ', net_write_timeout = 3600");
  await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
}

/** The tables that belong in a backup. */
export async function tablesIn(connection: Connection, schema: string): Promise<string[]> {
  const sql =
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY 1";
  const [rows] = (await connection.promise().query(sql, [schema])) as unknown as [{ name: string }[]];
  return rows.map((row) => row.name).filter((table) => !NOT_INCLUDED.includes(table));
}

async function* dumpRows(
  connection: Connection,
  schema: string,
  table: string,
): AsyncGenerator<string, Pick<TableCheck, 'rows' | 'sha256'>> {
  const { columns, key } = await describe(connection, schema, table);
  const list = columns.map((column) => name(column.name)).join(',');
  // MySQL shows only 6 digits of a FLOAT, unless it is read as a DOUBLE.
  const values = columns.map((column) => (column.type === 'float' ? `${name(column.name)} + 0E0` : name(column.name)));
  const order = key.length > 0 ? ` ORDER BY ${key.map(name).join(',')}` : '';
  const rows = connection
    .query({
      sql: `SELECT ${values.join(',')} FROM ${name(schema)}.${name(table)}${order}`,
      rowsAsArray: true,
      // Exactly as MySQL sends it, so no number, date or sign can change on the way.
      typeCast: (field) => field.buffer(),
    })
    .stream() as AsyncIterable<(Buffer | null)[]>;
  const insert = `INSERT INTO ${name(table)} (${list}) VALUES `;
  const hash = createHash('sha256');
  let count = 0;
  let size = 0;
  let waiting: string[] = [];
  for await (const row of rows) {
    const line = `(${row.map((value, index) => toSql(value, columns[index]?.type ?? '')).join(',')})`;
    hash.update(line);
    count += 1;
    size += line.length;
    waiting.push(line);
    if (size < MAX_STATEMENT) continue;
    yield `${insert}${waiting.join(',')};`;
    waiting = [];
    size = 0;
  }
  if (waiting.length > 0) yield `${insert}${waiting.join(',')};`;
  return { rows: count, sha256: hash.digest('hex') };
}

async function describe(connection: Connection, schema: string, table: string) {
  const db = connection.promise();
  // MySQL fills in generated columns itself.
  const [columns] = (await db.query(
    `SELECT column_name AS name, data_type AS type FROM information_schema.columns
     WHERE table_schema = ? AND table_name = ? AND generation_expression = '' ORDER BY ordinal_position`,
    [schema, table],
  )) as unknown as [{ name: string; type: string }[]];
  const [key] = (await db.query(
    `SELECT column_name AS name FROM information_schema.statistics
     WHERE table_schema = ? AND table_name = ? AND index_name = 'PRIMARY' ORDER BY seq_in_index`,
    [schema, table],
  )) as unknown as [{ name: string }[]];
  return { columns, key: key.map((column) => column.name) };
}

function toSql(value: Buffer | null, type: string): string {
  if (value === null) return 'NULL';
  if (NUMBERS.test(type)) return value.toString('latin1');
  return TEXTS.test(type) ? escape(value.toString('utf8')) : `X'${value.toString('hex')}'`;
}

const name = (text: string): string => escapeId(text, true);
