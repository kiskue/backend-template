import mysql, { type Connection } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../support/database.js';
import { whileItWaits } from '../../support/locks.js';

let database: TestDatabase;
/** The other side: a second login that stands in line for the same record. */
let other: Connection;

beforeAll(async () => {
  database = await createTestDatabase();
  await database.admin.query('CREATE TABLE notes (id VARCHAR(10) PRIMARY KEY, text VARCHAR(20) NOT NULL)');
  await database.admin.query("INSERT INTO notes VALUES ('a', 'old'), ('b', 'old'), ('c', 'old')");
  const { mysql: server } = inject('servers');
  other = await mysql.createConnection({
    host: server.host,
    port: server.port,
    user: 'root',
    password: server.rootPassword,
    database: database.config.db.name,
    allowPublicKeyRetrieval: true,
  });
});

afterAll(async () => {
  await other?.end();
  await database?.drop();
});

/** After a pause, reads the note without a lock, then waits for its lock and reads it again. */
const readTwice = (id: string, pause: number) => async () => {
  await new Promise((resolve) => setTimeout(resolve, pause));
  const read = async (lock: string) => {
    const [rows] = await other.query(`SELECT text FROM notes WHERE id = ? ${lock}`, [id]);
    return (rows as { text: string }[])[0]?.text;
  };
  const before = await read('');
  await other.query('START TRANSACTION');
  const after = await read('FOR UPDATE');
  await other.query('COMMIT');
  return [before, after];
};

const change = (id: string) => () => database.admin.query("UPDATE notes SET text = 'new' WHERE id = ?", [id]);

describe('whileItWaits, which makes two things arrive at the same moment', () => {
  it('saves the change only when the other side stands in line', async () => {
    const seen = await whileItWaits(database.admin, 'notes', 'a', readTwice('a', 300), change('a'));
    expect(seen).toEqual(['old', 'new']);
  });

  it('is not misled by a wait that ended just before', async () => {
    await whileItWaits(database.admin, 'notes', 'b', readTwice('b', 0), change('b'));
    // MySQL's list of transactions may still show that wait for a moment.
    const seen = await whileItWaits(database.admin, 'notes', 'c', readTwice('c', 300), change('c'));
    expect(seen).toEqual(['old', 'new']);
  });
});
