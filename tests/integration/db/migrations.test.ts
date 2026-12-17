import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDataSource } from '../../../src/platform/db/data-source.js';
import { type MigrateOptions, migrationStatus, runMigrations } from '../../../src/platform/db/schema/migrations.js';
import { createTestDatabase, type TestDatabase } from '../../support/database.js';
import { person, workspace } from '../../support/schema.js';

let database: TestDatabase;
let pc: ReturnType<typeof workspace>;
let db: DataSource;

beforeAll(async () => {
  database = await createTestDatabase();
  db = await openDataSource(database.config, 'migrator', { entities: [] });
});
beforeEach(async () => {
  await database.clean();
  pc = workspace(database.config);
});
afterAll(async () => {
  await db.destroy();
  await database.drop();
});

const file = (name: string, sql: string) => writeFileSync(join(pc.directory, name), sql);
const migrate = (options: Partial<MigrateOptions> = {}) =>
  runMigrations({
    db,
    config: database.config,
    directory: pc.directory,
    prompter: person(null).prompter,
    print: (line) => pc.printed.push(line),
    appliedBy: 'test@pc',
    ...options,
  });
const rows = async (sql: string) => (await database.admin.query(sql))[0] as Record<string, unknown>[];
const history = () =>
  rows(
    `SELECT name, done, statements, finishedAt, appliedBy, error FROM ${database.config.db.auditName}.schema_migrations`,
  );

const A = '20260101000000_a.sql';
const B = '20260102000000_b.sql';

describe('db:migrate', () => {
  it('runs each file once, in order, and records who did it [ISO 8.32]', async () => {
    file(B, 'ALTER TABLE a ADD note varchar(20) NULL;');
    file(A, 'CREATE TABLE a (id int PRIMARY KEY);\r\nINSERT INTO a VALUES (1);\r\n');
    expect(await migrate()).toEqual([A, B]);
    expect(await migrate()).toEqual([]);
    expect(await rows('SELECT * FROM a')).toEqual([{ id: 1, note: null }]);
    expect(await history()).toMatchObject([
      { name: A, done: 2, statements: 2, appliedBy: 'test@pc', error: null },
      { name: B, done: 1 },
    ]);
  });

  it('accepts other line endings but refuses a file that was edited after it ran', async () => {
    file(A, 'CREATE TABLE a (\n  id int\n);\n');
    await migrate();
    file(A, 'CREATE TABLE a (\r\n  id int\r\n);\r\n');
    await expect(migrate()).resolves.toEqual([]);
    file(A, 'CREATE TABLE a (\n  id bigint\n);\n');
    await expect(migrate()).rejects.toThrow(/was changed after it ran/);
  });

  it('continues at the failed statement once the cause is fixed', async () => {
    file(
      A,
      `CREATE TABLE a (name varchar(50));
       INSERT INTO a VALUES ('x'), ('too long');
       ALTER TABLE a MODIFY COLUMN name varchar(3) NULL;
       ALTER TABLE a ADD b int NULL;
       ALTER TABLE a ADD c int NULL;`,
    );
    await expect(migrate()).rejects.toThrow(/statement 3 of 5 failed: Data truncated/);
    expect(await rows('SELECT name FROM a')).toEqual([{ name: 'x' }, { name: 'too long' }]);
    expect(await history()).toMatchObject([
      { done: 2, finishedAt: null, error: expect.stringContaining('Data truncated') as string },
    ]);
    await database.admin.query("UPDATE a SET name = 'y' WHERE name = 'too long'");
    await migrate();
    expect(await rows('SELECT * FROM a')).toEqual([
      { name: 'x', b: null, c: null },
      { name: 'y', b: null, c: null },
    ]);
  });

  it('continues after the process was killed between a change and its record', async () => {
    file(A, 'CREATE TABLE a (id int);\nALTER TABLE a ADD b int NULL;');
    await migrate();
    await database.admin.query('ALTER TABLE a DROP COLUMN b');
    await database.admin.query(
      `UPDATE ${database.config.db.auditName}.schema_migrations SET done = 0, finishedAt = NULL, error = NULL`,
    );
    await migrate();
    expect(await rows('SHOW COLUMNS FROM a')).toHaveLength(2);
  });

  it('carries out a change of rows once, also when the process was killed before it could record that', async () => {
    file(A, 'CREATE TABLE a (price int);\nINSERT INTO a VALUES (2);\nUPDATE a SET price = price * 100;');
    // The worst moment: the change was carried out, but the record of it fails.
    const audit = database.config.db.auditName;
    await migrationStatus({ db, config: database.config, directory: pc.directory });
    await database.admin.query(`ALTER TABLE ${audit}.schema_migrations ADD CONSTRAINT stop CHECK (done <> 3)`);
    await expect(migrate()).rejects.toThrow(/statement 3 of 3 failed/);
    expect(await rows('SELECT price FROM a')).toEqual([{ price: 2 }]);
    await database.admin.query(`ALTER TABLE ${audit}.schema_migrations DROP CONSTRAINT stop`);
    await migrate();
    expect(await rows('SELECT price FROM a')).toEqual([{ price: 200 }]);
  });

  it('never takes a change of rows for done because its table is missing', async () => {
    file(A, 'CREATE TABLE a (id int);\nUPDATE missing SET id = 1;');
    await expect(migrate()).rejects.toThrow(/statement 2 of 2 failed/);
    // What a killed process leaves behind: no error was written down.
    await database.admin.query(`UPDATE ${database.config.db.auditName}.schema_migrations SET error = NULL`);
    await expect(migrate()).rejects.toThrow(/statement 2 of 2 failed/);
  });

  it('can be helped by a file with an earlier time, when rows on one server do not fit', async () => {
    const names = (...list: string[]) =>
      file(A, `CREATE TABLE a (name varchar(50));\nINSERT INTO a VALUES ${list.map((name) => `('${name}')`).join()};`);
    names('x', 'too long');
    await migrate();
    file(B, 'ALTER TABLE a MODIFY COLUMN name varchar(3) NULL;');
    await expect(migrate()).rejects.toThrow(/Data truncated/);
    const repair = '20260101235959_shorten-names.sql';
    file(repair, 'UPDATE a SET name = LEFT(name, 3) WHERE CHAR_LENGTH(name) > 3;');
    expect(await migrate()).toEqual([repair, B]);
    expect(await rows('SELECT name FROM a')).toEqual([{ name: 'x' }, { name: 'too' }]);
  });

  it('can move the same column to the trash twice in one run, as a new server does with old files', async () => {
    const remove = `-- deletes: a.note
      CREATE TABLE \`{{trash}}\`.\`{{stamp}}_a__note\` AS SELECT note FROM a;
      ALTER TABLE a DROP COLUMN note;`;
    file(A, 'CREATE TABLE a (id int, note int);');
    file(B, remove);
    file('20260103000000_c.sql', 'ALTER TABLE a ADD note int NULL;');
    file('20260104000000_d.sql', remove);
    await migrate({ acceptDeclared: true });
    const { trashName } = database.config.db;
    expect(await rows(`SHOW TABLES FROM ${trashName}`)).toHaveLength(2);
  });

  it('applies a file once when two deploys run at the same moment', async () => {
    file(A, 'CREATE TABLE a (id int);\nINSERT INTO a VALUES (1);\nDO SLEEP(0.3);');
    const other = await openDataSource(database.config, 'migrator', { entities: [] });
    const results = await Promise.all([migrate(), migrate({ db: other })]);
    await other.destroy();
    expect(results.flat()).toEqual([A]);
    expect(await rows('SELECT * FROM a')).toEqual([{ id: 1 }]);
  });

  it('gives up when another deploy holds the lock too long', async () => {
    const lock = `${database.config.db.name}:migrations`;
    await database.admin.query('SELECT GET_LOCK(?, 0)', [lock]);
    await expect(migrate({ lockSeconds: 1 })).rejects.toThrow(/still running/);
    await database.admin.query('SELECT RELEASE_LOCK(?)', [lock]);
  });
});

describe('db:migrate and deletions [ISO 8.10] [ISO 8.32]', () => {
  beforeEach(async () => {
    file(A, 'CREATE TABLE a (id int, note varchar(9));');
    await migrate();
  });
  const drop = '-- deletes: a.note\nCREATE TABLE b (id int);\nALTER TABLE a DROP COLUMN note;';

  it('refuses a deletion that the file does not announce', async () => {
    file(B, 'ALTER TABLE a DROP COLUMN note;');
    await expect(migrate({ deletes: ['a.note'] })).rejects.toThrow(/removes a\.note\. Add this line/);
  });

  it('changes nothing until the exact name is confirmed', async () => {
    file(B, drop);
    await expect(migrate()).rejects.toThrow(/Nothing was changed.*a\.note[\s\S]*--delete a\.note/);
    await expect(migrate({ prompter: person({ types: ['note'] }).prompter })).rejects.toThrow(/not confirmed/);
    await expect(rows('SELECT * FROM b')).rejects.toThrow(/doesn't exist/);
    await migrate({ prompter: person({ types: ['a.note'] }).prompter });
    expect(await rows('SHOW COLUMNS FROM a')).toHaveLength(1);
  });

  it('lets dev and staging accept announced deletions, but never production', async () => {
    file(B, drop);
    const production = { ...database.config, production: true };
    await expect(migrate({ config: production, acceptDeclared: true })).rejects.toThrow(/confirmed by name/);
    expect((await migrationStatus({ db, config: production, directory: pc.directory })).pending).toMatchObject([
      { name: B, deletions: ['a.note'] },
    ]);
    await migrate({ acceptDeclared: true });
    expect(await rows('SHOW COLUMNS FROM a')).toHaveLength(1);
  });

  it('asks for what only the first line of a file says, such as values that will be rounded', async () => {
    file(B, '-- deletes: a.id:values\nALTER TABLE a MODIFY COLUMN id smallint;');
    const { prompter, questions } = person({});
    await expect(migrate({ prompter })).rejects.toThrow(/--delete a\.id:values/);
    expect(questions).toEqual([
      `${B} rounds or cuts values of a.id. Type a.id:values to allow it, or press Enter to stop:`,
    ]);
    await migrate({ deletes: ['a.id:values'] });
  });

  it('refuses file names that would run in the wrong order', async () => {
    file('add-things.sql', 'SELECT 1;');
    await expect(migrate()).rejects.toThrow(/name it like/);
  });
});
