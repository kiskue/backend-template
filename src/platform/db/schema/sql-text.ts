/** Reads SQL text just well enough to split it and to notice statements that remove something. */

interface Token {
  /** `name` is a quoted identifier, `word` an unquoted word. */
  type: 'word' | 'name' | 'text' | 'symbol';
  value: string;
  start: number;
  end: number;
}

// Comments are skipped, except `/*! … */`, which MySQL runs as code.
const TOKEN =
  /(?<skip>\s+|--(?=\s|$)[^\n]*|#[^\n]*|\/\*(?!!)[\s\S]*?\*\/)|(?<code>\/\*!)|`(?<name>(?:[^`]|``)*)`|(?<text>'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*")|(?<word>[\w$@{}]+)|(?<symbol>[\s\S])/gu;

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  for (const match of sql.matchAll(TOKEN)) {
    const { skip, code, name, text, word, symbol } = match.groups ?? {};
    if (skip !== undefined) continue;
    if (code) throw new Error('Comments that start with /*! are run by MySQL, so they are not allowed here');
    const position = { start: match.index, end: match.index + match[0].length };
    if (name !== undefined) tokens.push({ type: 'name', value: name.replaceAll('``', '`'), ...position });
    else if (word !== undefined) tokens.push({ type: 'word', value: word.toUpperCase(), ...position });
    else if (text !== undefined) tokens.push({ type: 'text', value: text, ...position });
    else if (symbol === '`' || symbol === "'" || symbol === '"') throw new Error('A quote is never closed');
    else tokens.push({ type: 'symbol', value: symbol ?? '', ...position });
  }
  return tokens;
}

/** Splits a file into statements. Semicolons inside quotes and comments don't count. */
export function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let first: Token | undefined;
  let last: Token | undefined;
  const finish = () => {
    if (first && last) statements.push(sql.slice(first.start, last.end));
    first = last = undefined;
  };
  for (const token of tokenize(sql)) {
    if (token.type === 'symbol' && token.value === ';') {
      finish();
      continue;
    }
    first ??= token;
    last = token;
  }
  finish();
  return statements;
}

/** Ends the name of a table that loses rows, such as `items:rows`. */
export const ROWS = ':rows';
/** Ends the name of a column whose values can be rounded or cut, such as `items.price:values`. */
export const VALUES = ':values';

const KEEPS_DATA = new Set(['INDEX', 'KEY', 'PRIMARY', 'FOREIGN', 'CONSTRAINT', 'CHECK', 'DEFAULT', 'VIEW']);
const NOT_SUPPORTED = new Set(['TRIGGER', 'PROCEDURE', 'FUNCTION', 'EVENT', 'DATABASE', 'SCHEMA', 'USER', 'ROLE']);
const DELETES_NOTHING = new Set(['CREATE', 'INSERT', 'UPDATE', 'SELECT', 'SET', 'DO', 'ANALYZE', 'OPTIMIZE']);
const DATA_CHANGES = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'WITH']);
const MODIFIERS = new Set(['LOW_PRIORITY', 'DELAYED', 'QUICK', 'IGNORE', 'INTO']);

/** Changes rows, and not the tables themselves. Only this can be undone as long as it isn't saved. */
export const isDataChange = (statement: string): boolean => DATA_CHANGES.has(tokenize(statement)[0]?.value ?? '');

/**
 * Names everything a statement removes: `table`, `table.column`, or `table:rows`.
 * A renamed column or table counts, because code that still uses the old name stops working.
 * Refuses everything it doesn't know, such as `PREPARE`, which could hide a deletion.
 */
export function findDeletions(statement: string): string[] {
  const tokens = tokenize(statement);
  const word = (index: number) => (tokens[index]?.type === 'word' ? tokens[index].value : undefined);
  const start = word(0) ?? '';
  const refused = () => new Error(`"${statement.slice(0, 40)}" can't be used in a migration file`);
  if (NOT_SUPPORTED.has(word(1) ?? '') || word(1) === 'DEFINER') throw refused();
  if (DELETES_NOTHING.has(start)) return [];
  if (start === 'DROP') {
    if (word(1) === 'TABLE') return namesFrom(tokens, word(2) === 'IF' ? 4 : 2);
    return KEEPS_DATA.has(word(1) ?? '') ? [] : [statement];
  }
  if (start === 'TRUNCATE') return [readName(tokens, word(1) === 'TABLE' ? 2 : 1).name + ROWS];
  if (start === 'DELETE' || start === 'REPLACE') {
    let first = 1;
    while (MODIFIERS.has(word(first) ?? '')) first += 1;
    // Either `DELETE FROM a, b USING …` or `DELETE a, b FROM …`.
    return namesFrom(tokens, word(first) === 'FROM' ? first + 1 : first).map((name) => name + ROWS);
  }
  if (start === 'WITH') return findDeletions(statement.slice(mainPart(tokens)?.start ?? statement.length));
  if (start === 'RENAME') return renamedTables(tokens);
  if (start === 'ALTER' && word(1) === 'TABLE') return alterations(tokens);
  throw refused();
}

/** What comes after the lists in `WITH a AS (…), b AS (…) DELETE …`. */
function mainPart(tokens: Token[]): Token | undefined {
  let depth = 0;
  return tokens.find(({ type, value }) => {
    if (value === '(') depth += 1;
    if (value === ')') depth -= 1;
    return depth === 0 && type === 'word' && ['SELECT', 'UPDATE', 'DELETE'].includes(value);
  });
}

/** Reads `name`, `schema.name` or `name.*` at a position. The schema is left out of the result. */
function readName(tokens: Token[], index: number): { name: string; next: number } {
  const token = tokens[index];
  if (!token || (token.type !== 'name' && token.type !== 'word'))
    throw new Error('A name is missing in this statement');
  if (tokens[index + 1]?.value !== '.') return { name: original(token), next: index + 1 };
  if (tokens[index + 2]?.value === '*') return { name: original(token), next: index + 3 };
  return readName(tokens, index + 2);
}

const original = (token: Token): string => (token.type === 'word' ? token.value.toLowerCase() : token.value);

function namesFrom(tokens: Token[], from: number): string[] {
  const names: string[] = [];
  for (let index = from; index < tokens.length;) {
    const { name, next } = readName(tokens, index);
    names.push(name);
    if (tokens[next]?.value !== ',') break;
    index = next + 1;
  }
  return names;
}

function renamedTables(tokens: Token[]): string[] {
  const names: string[] = [];
  for (let index = 2; index < tokens.length;) {
    const from = readName(tokens, index);
    names.push(from.name);
    index = readName(tokens, from.next + 1).next + 1;
  }
  return names;
}

function alterations(tokens: Token[]): string[] {
  const { name: table, next } = readName(tokens, 2);
  const found: string[] = [];
  let depth = 0;
  for (let index = next; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.value === '(') depth += 1;
    if (token?.value === ')') depth -= 1;
    if (depth > 0 || token?.type !== 'word') continue;
    const following = tokens[index + 1];
    const isColumn = following?.type === 'word' && following.value === 'COLUMN';
    const target = tokens[index + (isColumn ? 2 : 1)];
    const ofPartition = following?.type === 'word' && ['PARTITION', 'TABLESPACE'].includes(following.value);
    if (ofPartition && ['DROP', 'TRUNCATE', 'EXCHANGE', 'DISCARD'].includes(token.value)) found.push(table + ROWS);
    else if (token.value === 'DROP' && following) {
      if (isColumn || following.type === 'name' || !KEEPS_DATA.has(following.value)) {
        if (target) found.push(`${table}.${original(target)}`);
      }
    }
    if (token.value === 'RENAME' && following) {
      if (isColumn && target) found.push(`${table}.${original(target)}`);
      else if (following.type === 'name' || !['INDEX', 'KEY'].includes(following.value)) found.push(table);
    }
    if (token.value === 'CHANGE' && target) {
      const renamed = tokens[index + (isColumn ? 3 : 2)];
      if (renamed && original(renamed) !== original(target)) found.push(`${table}.${original(target)}`);
    }
  }
  return found;
}

/** Puts every column and index of a CREATE TABLE on its own line, so a review is easy to read. */
export function formatCreateTable(sql: string): string {
  let depth = 0;
  let result = '';
  let copied = 0;
  for (const token of tokenize(sql)) {
    if (token.type !== 'symbol') continue;
    const opens = token.value === '(' && (depth += 1) === 1;
    const closes = token.value === ')' && (depth -= 1) === 0;
    const separates = token.value === ',' && depth === 1;
    if (!opens && !closes && !separates) continue;
    result += closes ? `${sql.slice(copied, token.start).trim()}\n)` : `${sql.slice(copied, token.end).trim()}\n  `;
    copied = token.end;
  }
  return result + sql.slice(copied);
}
