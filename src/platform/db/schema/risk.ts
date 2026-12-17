import { escape } from 'mysql2';
import {
  collationOf,
  type ColumnDefinition,
  parseDefinition,
  type SchemaChange,
  tableLabel,
  typeText,
} from './changes.js';
import type { SchemaInspector } from './inspector.js';
import { VALUES } from './sql-text.js';

export type Risk =
  | { level: 'safe' }
  /**
   * Fine to do, but a person should agree first. `changes` is the name that a server must ask for too, because
   * MySQL changes values there without an error.
   */
  | { level: 'confirm'; reason: string; changes?: string }
  /** MySQL would refuse it. The data or the code must change first. */
  | { level: 'blocked'; reason: string }
  | { level: 'delete'; name: string; rows: number };

const INTEGERS = ['tinyint', 'smallint', 'mediumint', 'int', 'bigint'];
const TEXTS = ['tinytext', 'text', 'mediumtext', 'longtext'];
const NUMBERS = [...INTEGERS, 'decimal', 'float', 'double'];
const SAFE: Risk = { level: 'safe' };

interface More {
  /** The old name of a column that gets a new one in the same step. */
  renamedFrom?: string | undefined;
  /** The same step also links this column to another table. */
  isLink?: boolean;
}

/** Judges one change against the rows that exist now. Servers have other rows, so it also says what happens there. */
export async function assess(
  change: SchemaChange,
  inspector: SchemaInspector,
  { renamedFrom, isLink = false }: More = {},
): Promise<Risk> {
  switch (change.kind) {
    case 'create-table':
    case 'drop-index':
    case 'drop-foreign-key':
    case 'add-foreign-key':
      return SAFE;
    case 'other':
      return { level: 'confirm', reason: `db:sync doesn't know this kind of change: ${change.sql}` };
    case 'drop-column': {
      const rows = await inspector.count(change.table, `\`${change.column}\` IS NOT NULL`);
      return { level: 'delete', name: `${tableLabel(change.table)}.${change.column}`, rows };
    }
    case 'add-column':
      return assessNewColumn(change, inspector, isLink);
    case 'add-index':
      return assessIndex(change, inspector);
    case 'modify-column':
      return assessChangedColumn(change, inspector, renamedFrom ?? change.column);
  }
}

type ColumnChange = Extract<SchemaChange, { definition: string }>;

async function assessNewColumn(change: ColumnChange, inspector: SchemaInspector, isLink: boolean): Promise<Risk> {
  const { nullable, hasDefault } = parseDefinition(change.definition);
  if (nullable || hasDefault) return SAFE;
  const rows = await inspector.count(change.table);
  const required = `${label(change)} is required and has no default.`;
  const here = `${people(rows)} here`;
  const later = 'Safer: make it optional, fill it, and make it required in a later release';
  if (isLink && rows > 0) {
    return { level: 'blocked', reason: `${required} It must point to another table, and ${here} can't. ${later}` };
  }
  const reason = isLink
    ? `${required} It must point to another table, so on a server where ${tableLabel(change.table)} has rows the ` +
      `deploy stops halfway, and no version can add rows until somebody repairs it. ${later}`
    : `${required} MySQL fills the rows that are already there with an empty value (${here}), and the version that ` +
      "runs on a server can't add rows until the new one is live. Safer: make it optional or give it a default";
  return { level: 'confirm', reason };
}

async function assessIndex(
  change: Extract<SchemaChange, { kind: 'add-index' }>,
  inspector: SchemaInspector,
): Promise<Risk> {
  if (!change.unique) return SAFE;
  const existing = await inspector.columns(change.table);
  const columns = change.columns.split(', ').map((column) => column.replaceAll('`', ''));
  if (!columns.every((column) => existing.has(column))) return SAFE;
  const repeated = await inspector.duplicates(change.table, change.columns);
  if (repeated === 0) return SAFE;
  const where = `${tableLabel(change.table)} (${columns.join(', ')})`;
  return { level: 'blocked', reason: `${where} must be unique, but ${repeated} value(s) appear more than once` };
}

async function assessChangedColumn(change: ColumnChange, inspector: SchemaInspector, source: string): Promise<Risk> {
  const from = (await inspector.columns(change.table)).get(source);
  if (!from) return { level: 'confirm', reason: `${label(change)} can't be compared with the database` };
  const to = parseDefinition(change.definition);
  const problems: string[] = [];
  const widens = holdsEveryValue(from, to);

  if (from.nullable && !to.nullable) {
    const empty = await inspector.count(change.table, `\`${source}\` IS NULL`);
    if (empty > 0) problems.push(`${people(empty)} have no value`);
  }
  const condition = widens ? undefined : misfit(source, from, to);
  if (condition) {
    const rows = await inspector.count(change.table, condition);
    if (rows > 0) problems.push(`${people(rows)} don't fit ${typeText(to)}`);
  }
  if (problems.length > 0) return { level: 'blocked', reason: `${label(change)}: ${problems.join(' and ')}` };
  const collation = collationOf(change.definition);
  const compares = from.collation !== null && from.collation !== collation;
  if (widens && !compares && (to.nullable || !from.nullable)) return SAFE;

  const other = compares ? `compares text as ${collation} instead of ${from.collation}` : 'becomes required';
  const what = widens ? other : `changes from ${typeText(from)} to ${typeText(to)}`;
  if (widens || refusesMisfits(from, to)) {
    const note = "Every row here fits. If one on another server doesn't, the deploy stops there and nothing is lost";
    return { level: 'confirm', reason: `${label(change)} ${what}. ${note}` };
  }
  const note = condition
    ? "Every row here fits, but on another server MySQL rounds or cuts values that don't, without an error"
    : `MySQL converts ${people(await inspector.count(change.table, `\`${source}\` IS NOT NULL`))} here, which can change values`;
  return { level: 'confirm', reason: `${label(change)} ${what}. ${note}`, changes: `${label(change)}${VALUES}` };
}

/** True when MySQL refuses every value that doesn't fit. For all others it rounds or cuts, also in strict mode. */
function refusesMisfits(from: ColumnDefinition, to: ColumnDefinition): boolean {
  if (['varchar', 'char', ...TEXTS].includes(to.type)) return true;
  if (to.type === 'enum') return !NUMBERS.includes(from.type);
  if (INTEGERS.includes(from.type)) return INTEGERS.includes(to.type) || to.type === 'decimal';
  return from.type === 'decimal' && to.type === 'decimal' && Number(to.args[1] ?? 0) >= Number(from.args[1] ?? 0);
}

const label = (change: ColumnChange) => `${tableLabel(change.table)}.${change.column}`;
const people = (rows: number) => (rows === 1 ? '1 row' : `${rows.toLocaleString('en')} rows`);

/** True when every value of `from` surely fits `to`, so nothing has to be checked or asked. */
export function holdsEveryValue(from: ColumnDefinition, to: ColumnDefinition): boolean {
  const size = (definition: ColumnDefinition, fallback: number) => Number(definition.args[0] ?? fallback);
  const [fromInteger, toInteger] = [INTEGERS.indexOf(from.type), INTEGERS.indexOf(to.type)];
  if (fromInteger >= 0 && toInteger >= 0) {
    return from.unsigned === to.unsigned ? toInteger >= fromInteger : from.unsigned && toInteger > fromInteger;
  }
  if (TEXTS.includes(from.type) && TEXTS.includes(to.type)) return TEXTS.indexOf(to.type) >= TEXTS.indexOf(from.type);
  if (['varchar', 'char'].includes(from.type)) {
    if (to.type === 'varchar' || (to.type === 'char' && from.type === 'char')) return size(to, 1) >= size(from, 1);
    return TEXTS.indexOf(to.type) >= 1;
  }
  if (from.type === 'enum') {
    if (to.type === 'enum') return from.args.every((value) => to.args.includes(value));
    return to.type === 'varchar' && from.args.every((value) => value.length <= size(to, 1));
  }
  if (from.type === 'date' && to.type === 'datetime') return true;
  if (from.type !== to.type || (to.unsigned && !from.unsigned)) return false;
  if (from.type === 'decimal') {
    const [scaleFrom, scaleTo] = [Number(from.args[1] ?? 0), Number(to.args[1] ?? 0)];
    return scaleTo >= scaleFrom && size(to, 10) - scaleTo >= size(from, 10) - scaleFrom;
  }
  return size(to, 0) >= size(from, 0);
}

/** SQL that finds rows whose value would be refused or changed. Undefined when that can't be known. */
function misfit(name: string, from: ColumnDefinition, to: ColumnDefinition): string | undefined {
  const column = `\`${name}\``;
  const isNumber = NUMBERS.includes(from.type);
  if (to.type === 'varchar' || to.type === 'char') return `CHAR_LENGTH(${column}) > ${Number(to.args[0] ?? 1)}`;
  if (to.type === 'enum') return `CAST(${column} AS CHAR) NOT IN (${to.args.map((value) => escape(value)).join(', ')})`;
  if (INTEGERS.includes(to.type)) {
    const bits = [8n, 16n, 24n, 32n, 64n][INTEGERS.indexOf(to.type)] ?? 64n;
    const [min, max] = to.unsigned ? [0n, 2n ** bits - 1n] : [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n];
    const value = `CAST(${column} AS DECIMAL(40, 10))`;
    const outside = `${value} <> ROUND(${value}) OR ${value} NOT BETWEEN ${min} AND ${max}`;
    return isNumber ? outside : `${column} NOT REGEXP '^-?[0-9]{1,20}$' OR ${outside}`;
  }
  if (to.type === 'decimal') {
    const [precision, scale] = [Number(to.args[0] ?? 10), Number(to.args[1] ?? 0)];
    const changed = `NOT (CAST(${column} AS DECIMAL(${precision}, ${scale})) <=> CAST(${column} AS DECIMAL(65, 20)))`;
    return isNumber ? changed : `${column} NOT REGEXP '^-?[0-9]+(\\\\.[0-9]+)?$' OR ${changed}`;
  }
  if (from.type === 'datetime' && to.type === 'date') return `TIME(${column}) <> 0`;
  if (from.type === 'datetime' && to.type === 'datetime') {
    return `NOT (CAST(${column} AS DATETIME(${Number(to.args[0] ?? 0)})) <=> ${column})`;
  }
  return undefined;
}
