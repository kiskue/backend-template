import { createPool } from 'mysql2';
import { Column, type DataSource, Entity } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BaseEntity } from '../../../src/platform/db/base-entity.js';
import { encrypted, useEncryptionKeys, wholeNumber } from '../../../src/platform/db/columns.js';
import { clockDifference, connectionOptions, openDataSource } from '../../../src/platform/db/data-source.js';
import { inTransaction, lockById, onCommit, removeMany, updateMany } from '../../../src/platform/db/transaction.js';
import { toAppError } from '../../../src/platform/http/error-handler.js';
import { testConfig } from '../../support/config.js';
import { createTestDatabase, type TestDatabase } from '../../support/database.js';

@Entity('people')
class Person extends BaseEntity {
  @Column({ type: 'varchar', length: 100 })
  name!: string;

  @Column({ type: 'bigint', default: 0, transformer: wholeNumber })
  points!: number;

  @Column({ type: 'varchar', length: 300, nullable: true, transformer: encrypted('people.note') })
  note!: string | null;
}

let database: TestDatabase;
let db: DataSource;

beforeAll(async () => {
  database = await createTestDatabase();
  useEncryptionKeys(database.config.secrets.encryption);
  const migrator = await openDataSource(database.config, 'migrator', { entities: [Person] });
  await migrator.synchronize();
  await migrator.destroy();
  db = await openDataSource(database.config, 'app', { entities: [Person] });
});
afterAll(async () => {
  await db.destroy();
  await database.drop();
});

const add = (name: string, more: Partial<Person> = {}) =>
  db.getRepository(Person).save(Object.assign(new Person(), { name, ...more }));
const find = (id: string) => db.getRepository(Person).findOneByOrFail({ id });

it('a clock that is wrong is noticed [ISO 8.17]', async () => {
  expect(await clockDifference(db)).toBeGreaterThanOrEqual(0);
  const server = (offset: number) => ({ query: () => Promise.resolve([{ now: Date.now() + offset }]) });
  const difference = (offset: number) => clockDifference(server(offset) as unknown as DataSource);
  expect(await difference(0)).toBe(0);
  for (const offset of [7000, -7000]) expect(await difference(offset)).toBeGreaterThan(6900);
});

describe('stored values', () => {
  it.each(['Peña', 'Ångström', "O'Brien", '👍🏽', 'ʻokina 日本'])('keeps %s exactly', async (name) => {
    const { id } = await add(name);
    expect((await find(id)).name).toBe(name);
  });

  it('keeps times in UTC whatever the time zone of the server is', async () => {
    const before = process.env.TZ;
    process.env.TZ = 'Asia/Manila';
    try {
      const { id } = await add('time');
      const found = await find(id);
      expect(Math.abs(found.createdAt.getTime() - Date.now())).toBeLessThan(5000);
      const [rows] = await database.admin.query(
        'SELECT CAST(createdAt AS CHAR) AS savedText FROM people WHERE id = ?',
        [id],
      );
      const { savedText } = (rows as { savedText: string }[])[0] ?? { savedText: '' };
      expect(`${savedText.replace(' ', 'T')}Z`).toBe(found.createdAt.toISOString());
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('gives every change a later time than the one before, down to the millisecond', async () => {
    const person = await add('busy');
    const times = [person.createdAt, person.updatedAt];
    for (const name of ['a', 'b', 'c']) {
      await db.getRepository(Person).save(Object.assign(person, { name }));
      times.push((await find(person.id)).updatedAt);
    }
    const [created = 0, first = 0, ...changes] = times.map((time) => time.getTime());
    expect(first).toBe(created);
    changes.reduce((before, after) => (expect(after).toBeGreaterThan(before), after), created);
    // One that is ahead, for example from another server, doesn't turn the order around.
    await database.admin.query('UPDATE people SET updatedAt = NOW(3) + INTERVAL 1 HOUR WHERE id = ?', [person.id]);
    const ahead = await find(person.id);
    const before = ahead.updatedAt;
    await db.getRepository(Person).save(Object.assign(ahead, { name: 'd' }));
    expect((await find(person.id)).updatedAt.getTime()).toBe(before.getTime() + 1);
  });

  it('answers "try again" when too many requests already wait for a connection', async () => {
    const pool = createPool({ ...connectionOptions(database.config, 'app'), connectionLimit: 1, queueLimit: 1 });
    const answers = await Promise.allSettled([1, 2, 3].map(() => pool.promise().query('SELECT SLEEP(0.2)')));
    pool.end();
    const [refused] = answers.filter((answer) => answer.status === 'rejected');
    expect(toAppError(refused?.reason)).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
  });

  it('checks over TLS that the server is the one in DB_HOST [ISO 8.24]', () => {
    const { ssl } = connectionOptions(testConfig({ DB_TLS: 'on', DB_HOST: 'db.internal' }), 'app');
    expect(ssl).toMatchObject({ verifyIdentity: true, rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  it('reads large whole numbers exactly or not at all', async () => {
    const { id } = await add('rich', { points: Number.MAX_SAFE_INTEGER });
    expect((await find(id)).points).toBe(Number.MAX_SAFE_INTEGER);
    await database.admin.query('UPDATE people SET points = 9007199254740993 WHERE id = ?', [id]);
    await expect(find(id)).rejects.toThrow(/too large/);
    await expect(add('part', { points: 1.5 })).rejects.toThrow(/not a whole number/);
  });

  it('encrypts marked columns [ISO 8.24]', async () => {
    const { id } = await add('secret', { note: 'JBSWY3DP' });
    const [rows] = await database.admin.query('SELECT note FROM people WHERE id = ?', [id]);
    expect(JSON.stringify(rows)).not.toContain('JBSWY3DP');
    expect((await find(id)).note).toBe('JBSWY3DP');
  });

  it('refuses text that is too long instead of cutting it', async () => {
    await expect(add('x'.repeat(101))).rejects.toThrow(/Data too long/);
  });
});

describe('connections', () => {
  it('recovers after the server closes every connection', async () => {
    await Promise.all(Array.from({ length: 5 }, () => db.query('SELECT SLEEP(0.05)')));
    const [rows] = await database.admin.query('SELECT id FROM information_schema.processlist WHERE user = ?', [
      database.config.db.logins.app.user,
    ]);
    const ids = (rows as { id?: number; ID?: number }[]).map((row) => row.id ?? row.ID);
    expect(ids.length).toBeGreaterThan(1);
    for (const id of ids) await database.admin.query(`KILL ${id}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(Promise.all([db.query('SELECT 1'), db.query('SELECT 1')])).resolves.toHaveLength(2);
  });

  it('uses the same strict session rules everywhere', async () => {
    const [row] = await db.query<Record<string, string>[]>(
      'SELECT @@time_zone AS zone, @@sql_mode AS mode, @@transaction_isolation AS isolation',
    );
    expect(row).toMatchObject({ zone: '+00:00', isolation: 'READ-COMMITTED' });
    expect(row?.mode).toContain('STRICT_ALL_TABLES');
  });

  it('gives the running app no right to change tables [ISO 8.2]', async () => {
    for (const sql of [
      'CREATE TABLE x (id int)',
      'ALTER TABLE people ADD x int',
      'DROP TABLE people',
      `CREATE TABLE ${database.config.db.auditName}.x (id int)`,
      `SELECT * FROM ${database.config.db.trashName}.x`,
    ]) {
      await expect(db.query(sql), sql).rejects.toThrow(/denied/);
    }
  });
});

describe('transactions', () => {
  it('runs callbacks after saving only', async () => {
    const calls: string[] = [];
    await inTransaction(db, async (tx) => {
      onCommit(tx, () => calls.push('saved'));
      await tx.query('SELECT 1');
      expect(calls).toEqual([]);
    });
    await expect(
      inTransaction(db, (tx) => {
        onCommit(tx, () => calls.push('rolled back'));
        return Promise.reject(new Error('stop'));
      }),
    ).rejects.toThrow('stop');
    expect(calls).toEqual(['saved']);
  });

  it('runs again after a deadlock', async () => {
    const [a, b] = [await add('a'), await add('b')];
    const lockBoth = (first: string, second: string) =>
      inTransaction(db, async (tx) => {
        await lockById(tx, Person, first);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await lockById(tx, Person, second);
        return 'done';
      });
    await expect(Promise.all([lockBoth(a.id, b.id), lockBoth(b.id, a.id)])).resolves.toEqual(['done', 'done']);
  });

  it('changes and removes many records one by one', async () => {
    await Promise.all(['many', 'many', 'many'].map((name) => add(name)));
    expect(await inTransaction(db, (tx) => updateMany(tx, Person, { name: 'many' }, { points: 5 }))).toBe(3);
    expect(await db.getRepository(Person).countBy({ name: 'many', points: 5 })).toBe(3);
    expect(await inTransaction(db, (tx) => removeMany(tx, Person, { name: 'many' }))).toBe(3);
    expect(await db.getRepository(Person).countBy({ name: 'many' })).toBe(0);
  });
});
