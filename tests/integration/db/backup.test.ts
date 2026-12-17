import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import mysql from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../src/modules/audit/audit.service.js';
import { DigestService } from '../../../src/modules/audit/digest.service.js';
import { newUser, User } from '../../../src/modules/users/user.entity.js';
import type { AppConfig } from '../../../src/platform/config/config.js';
import { Backups, type Contents } from '../../../src/platform/db/backup/backups.js';
import { dumpSql, type TableCheck } from '../../../src/platform/db/backup/sql-dump.js';
import { connectionOptions, openDataSource } from '../../../src/platform/db/data-source.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { ENTITIES } from '../../../src/app/entities.js';
import { type AppDatabase, createAppDatabase } from '../../support/app-database.js';
import { createTestDatabase } from '../../support/database.js';

/** Values that are easily damaged on the way through SQL, gzip and a file. */
const ODD_TABLE = `CREATE TABLE odd (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  words TEXT, fixed CHAR(5), bytes VARBINARY(20), big BIGINT, exact DECIMAL(20,4), ratio DOUBLE, flag TINYINT(1),
  at DATETIME(3), day DATE, clock TIME(3), stamp TIMESTAMP(3) NULL, more JSON, kind ENUM('a','b''c'), bits BIT(4),
  twice BIGINT GENERATED ALWAYS AS (exact * 2) STORED, small FLOAT,
  \`order\` VARCHAR(20) DEFAULT 'it''s\\nnew' COMMENT 'two\\nlines; and a ''quote'''
)`;
const ODD_WORDS = [
  '',
  'O\'Brien \\ "x" `y`',
  'line\nline\r\n\u2028\u2029\0end',
  'Niña 🎉 %_',
  "'); DROP TABLE odd; --",
];

let app: AppDatabase;
let folder: string;
let backups: Backups;
let saved: Contents;
let path: string;
beforeAll(async () => {
  app = await createAppDatabase();
  folder = await mkdtemp(join(tmpdir(), 'backups-'));
  backups = new Backups(withFolder(app.config, folder));
  await inTransaction(app.db, async (tx) => {
    await tx.save(newUser({ email: 'juan@shop.test', name: 'Juan', mfaSecret: 'SECRET2FA' }));
    await new AuditService(app.db).record({ action: 'login.success' }, tx);
  });
  await app.admin.query(ODD_TABLE);
  await app.admin.query('SET sql_mode = "NO_AUTO_VALUE_ON_ZERO"');
  for (const [id, words] of ODD_WORDS.entries()) {
    await app.admin.query('INSERT INTO odd SET ?', {
      id,
      words,
      fixed: 'ab',
      bytes: randomBytes(id * 4),
      big: '-9223372036854775808',
      exact: '-1234567890123456.7891',
      ratio: 0.1 + 0.2,
      small: 16777215,
      flag: 1,
      at: '2026-12-16 23:59:59.999',
      day: '2028-02-29',
      clock: '-12:30:00.125',
      stamp: '2026-03-08 02:30:00.001',
      more: JSON.stringify({ text: 'a "quote"\n\\', big: 12345678901, list: [null, true, 1.5] }),
      kind: "b'c",
      bits: 5,
    });
  }
  await app.admin.query('INSERT INTO odd (id) VALUES (900)');
  // Enough that the file has several pieces, also after compressing.
  await app.admin.query('CREATE TABLE large (id INT PRIMARY KEY, data MEDIUMBLOB)');
  for (const id of [1, 2, 3]) await app.admin.query('INSERT INTO large VALUES (?, ?)', [id, randomBytes(700_000)]);
  saved = (await backups.create()) as Contents;
  path = join(folder, saved.file);
});
afterAll(async () => {
  await app.admin.query(`DROP DATABASE IF EXISTS \`${app.config.db.restoreName}\``);
  await app.drop();
  await rm(folder, { recursive: true, force: true });
});

const withFolder = (config: AppConfig, to: string): AppConfig => ({
  ...config,
  backup: { ...config.backup, folder: to },
});
const schemas = async () => {
  const [rows] = await app.admin.query('SHOW DATABASES LIKE ?', [`${app.config.db.name}%`]);
  return (rows as object[]).length;
};

describe('a backup [ISO 8.13]', () => {
  it('has every table of both schemas, encrypted, and only for the user of the app', async () => {
    const tables = ENTITIES.length + 2;
    expect(saved).toMatchObject({ tables, rows: 2 + ODD_WORDS.length + 1 + 3 + 1 });
    expect(saved.file).toMatch(/^t\w+-test-\d{8}T\d{6}Z\.sql\.gz\.enc$/);
    const contents = await readFile(path);
    expect(contents.subarray(0, 11).toString()).toBe('BACKUP1 k1 ');
    expect(contents.includes('juan@shop.test')).toBe(false);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(folder)).toEqual([saved.file]);
  });

  it('brings back exactly what was there, and cleans up after the test', async () => {
    const before = await schemas();
    expect(await backups.test(path)).toEqual({ ...saved, problems: [] });
    expect(await schemas()).toBe(before);
  });

  it('can stay next to the real database, to look up old data', async () => {
    await backups.test(path, { keep: true });
    const read = async (schema: string) => {
      const [rows] = await app.admin.query(`SELECT * FROM \`${schema}\`.odd ORDER BY id`);
      const [[{ sql }]] = (await app.admin.query(`SHOW CREATE TABLE \`${schema}\`.odd`)) as unknown as [
        [{ sql: string }],
      ];
      return { rows, sql };
    };
    const restored = await read(app.config.db.restoreName);
    expect(restored).toEqual(await read(app.config.db.name));
    expect((restored.rows as { words: string }[]).slice(0, ODD_WORDS.length).map(({ words }) => words)).toEqual(
      ODD_WORDS,
    );
  });

  it('shows everything as it was at one moment, although the app goes on', async () => {
    const connection = mysql.createConnection(connectionOptions(app.config, 'app'));
    const checks: TableCheck[] = [];
    const { name, auditName } = app.config.db;
    const sql = dumpSql(connection, [name, auditName], (check) => checks.push(check));
    await sql.next();
    const late = newUser({ email: 'late@shop.test', name: 'Late' });
    await inTransaction(app.db, (tx) => tx.save(late));
    for await (const line of sql) expect(line).not.toContain('late@shop.test');
    connection.destroy();
    expect(checks.find(({ table }) => table === 'users')?.rows).toBe(1);
    expect(checks.find(({ table }) => table === 'audit_logs')?.rows).toBe(2);
  });

  it('names the tables that did not come back as they were', async () => {
    const changed = join(folder, 'changed');
    const lines: string[] = [];
    for await (const line of backups.read(path)) lines.push(line);
    const from = (some: string[]) => Readable.from(some) as AsyncIterable<string>;
    const other = new Backups(app.config);
    other.read = async function* () {
      yield* from(lines.map((line) => (line.startsWith('INSERT INTO `odd`') ? line.replace('Brien', 'Brian') : line)));
    };
    await copyFile(path, changed);
    expect((await other.test(changed)).problems).toEqual(['"odd" has other contents than before']);
    other.read = async function* () {
      yield* from(lines.filter((line) => !line.startsWith('INSERT INTO `odd`')));
    };
    expect((await other.test(changed)).problems).toEqual(['"odd" had 6 rows and now has 0']);
    await rm(changed);
  });
});

describe('a backup that cannot be used', () => {
  const PIECE = 1024 * 1024 + 16;
  it('is recognised, whatever is wrong with it [ISO 8.24]', async () => {
    const good = await readFile(path);
    const start = good.indexOf(10) + 1;
    expect(good.length).toBeGreaterThan(start + PIECE);
    const flipped = Buffer.from(good);
    flipped.writeUInt8(flipped.readUInt8(good.length - 100) ^ 1, good.length - 100);
    const cases: [string, Buffer, string][] = [
      ['one changed bit', flipped, 'is damaged or incomplete'],
      ['its end is missing', good.subarray(0, -1), 'is damaged or incomplete'],
      ['whole pieces are missing at the end', good.subarray(0, start + PIECE), 'is damaged or incomplete'],
      ['nothing after the first line', good.subarray(0, start), 'is damaged or incomplete'],
      ['another file', Buffer.from('-- MySQL dump\n'), 'is not a backup'],
      ['an empty file', Buffer.alloc(0), 'is not a backup'],
      ['a key that we no longer have', Buffer.from(good.toString('latin1').replace(' k1 ', ' k0 '), 'latin1'), '"k0"'],
    ];
    for (const [what, contents, problem] of cases) {
      const file = join(folder, 'broken');
      await writeFile(file, contents);
      await expect(backups.test(file), what).rejects.toThrow(problem);
    }
    await rm(join(folder, 'broken'));
  });

  it('leaves nothing behind when it was stopped halfway', async () => {
    const stop = new AbortController();
    const making = backups.create({ now: new Date('2030-01-01'), signal: stop.signal });
    stop.abort();
    await expect(making).rejects.toThrow();
    expect(await readdir(folder)).toEqual([saved.file]);
  });
});

describe('bringing the real database back', () => {
  it('works on an empty server, and the app continues with it', async () => {
    const empty = await createTestDatabase();
    const other = new Backups(empty.config);
    expect(await other.restore(path)).toMatchObject({ tables: saved.tables, problems: [] });
    const db = await openDataSource(empty.config, 'app', { entities: ENTITIES });
    try {
      expect(await db.getRepository(User).find()).toMatchObject([{ email: 'juan@shop.test', mfaSecret: 'SECRET2FA' }]);
      expect((await new DigestService(db, empty.config.secrets.encryption).verify()).problem).toBeNull();
      // Never over something that is there.
      await expect(other.restore(path)).rejects.toThrow('must be empty first');
      expect(await db.getRepository(User).count()).toBe(1);
      // It still belongs to the project that it was made for.
      const [owners] = await empty.admin.query(`SELECT name FROM ${empty.config.db.auditName}.database_owner`);
      expect(owners).toEqual([{ name: `${empty.config.app.name}:test` }]);
    } finally {
      await db.destroy();
      await empty.drop();
    }
  });

  it('has nothing to save before the first table exists', async () => {
    const empty = await createTestDatabase();
    const other = await mkdtemp(join(tmpdir(), 'backups-'));
    expect(await new Backups(withFolder(empty.config, other)).create()).toBeNull();
    expect(await readdir(other)).toEqual([]);
    await empty.drop();
    await rm(other, { recursive: true });
  });
});

describe('old backups', () => {
  it('are deleted, but never the last three, and never files of another app', async () => {
    const own = await mkdtemp(join(tmpdir(), 'backups-'));
    const { app: names } = app.config;
    const file = (day: string, name = names.name) => `${name}-${names.env}-202611${day}T013000Z.sql.gz.enc`;
    const others = [file('01', 'other-shop'), 'notes.txt'];
    for (const name of [...['01', '02', '03', '20', '21'].map((day) => file(day)), ...others]) {
      await writeFile(join(own, name), '');
    }
    const { backup } = app.config;
    const kept = new Backups({ ...app.config, backup: { ...backup, folder: own, keepDays: 14 } });
    expect(await kept.removeOld(new Date('2026-11-22T00:00:00Z'))).toBe(2);
    expect((await readdir(own)).sort()).toEqual([file('03'), file('20'), file('21'), ...others].sort());
    expect(await kept.removeOld(new Date('2027-11-22T00:00:00Z'))).toBe(0);
    await rm(own, { recursive: true });
  });

  it('are not the only thing cleaned up: one that stopped halfway goes too, but not while it is being made', async () => {
    const own = await mkdtemp(join(tmpdir(), 'backups-'));
    const { app: names } = app.config;
    const unfinished = [
      `${names.name}-${names.env}-20261101T013000Z.sql.gz.enc.part`,
      'other-shop-test-1.sql.gz.enc.part',
    ];
    for (const name of unfinished) await writeFile(join(own, name), 'half');
    const kept = new Backups(withFolder(app.config, own));
    await kept.removeOld(new Date(Date.now() + 23 * 3_600_000));
    expect(await readdir(own)).toHaveLength(2);
    await kept.removeOld(new Date(Date.now() + 25 * 3_600_000));
    expect(await readdir(own)).toEqual([unfinished[1]]);
    await rm(own, { recursive: true });
  });
});
