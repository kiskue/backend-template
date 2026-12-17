import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, withDatabase } from '../../../src/app/database.js';
import type { AppConfig } from '../../../src/platform/config/config.js';
import { createDatabase } from '../../../src/platform/db/logins.js';
import { migrationStatus } from '../../../src/platform/db/schema/migrations.js';
import { testConfig } from '../../support/config.js';
import { createTestDatabase, type TestDatabase } from '../../support/database.js';

let shop: TestDatabase;
beforeAll(async () => {
  shop = await createTestDatabase();
});
afterAll(() => shop.drop());

/** What another project on the same server would have in its settings. */
const withSettings = (env: Record<string, string>): AppConfig => testConfig({ ...shop.env, ...env });
const schemasLike = async (pattern: string) => {
  const [rows] = await shop.admin.query('SHOW DATABASES LIKE ?', [pattern]);
  return (rows as object[]).length;
};
const canLogIn = () => withDatabase(shop.config, 'app', (db) => db.query('SELECT 1 AS works'));

describe('two projects on one MySQL server', () => {
  it('can not share a database by accident, and the first one keeps its passwords [ISO 8.31]', async () => {
    const copy = withSettings({ APP_NAME: 'copied-shop', DB_PASSWORD: 'another-one' });
    await expect(createDatabase(shop.admin, copy)).rejects.toThrow(
      `The database "${shop.config.db.name}" on ${shop.config.db.host} belongs to "${shop.config.app.name}:test", ` +
        'and these settings are for "copied-shop:test"',
    );
    expect(await canLogIn()).toEqual([{ works: 1 }]);
  });

  it('can not share logins either, because the second one would change the passwords', async () => {
    const name = `${shop.config.db.name}b`;
    const second = withSettings({ APP_NAME: 'second-shop', DB_NAME: name, DB_PASSWORD: 'another-one' });
    await expect(createDatabase(shop.admin, second)).rejects.toThrow(
      `The login "${shop.config.db.logins.app.user}" already exists for the database "${shop.config.db.name}"`,
    );
    expect(await schemasLike(`${name}%`)).toBe(0);
    expect(await canLogIn()).toEqual([{ works: 1 }]);
  });

  it('can have names that only differ a little', async () => {
    const id = shop.config.db.name;
    const names = { DB_USER: `${id}_app2`, DB_MIGRATOR_USER: `${id}_migrator2`, DB_MAINTENANCE_USER: `${id}_maint2` };
    const second = withSettings({ APP_NAME: 'second-shop', DB_NAME: `${id}2`, ...names });
    await createDatabase(shop.admin, second);
    await withDatabase(second, 'app', (db) => db.query('SELECT 1'));
    const { db } = second;
    await shop.admin.query([db.name, db.auditName, db.trashName].map((name) => `DROP DATABASE \`${name}\``).join(';'));
    await shop.admin.query(
      Object.values(names)
        .map((user) => `DROP USER '${user}'`)
        .join(';'),
    );
  });

  it('is refused when the login is an administrator, whose password must stay as it is', async () => {
    const id = `t${randomBytes(5).toString('hex')}`;
    const settings = withSettings({ APP_NAME: id, DB_NAME: id, DB_USER: 'root' });
    await expect(createDatabase(shop.admin, settings)).rejects.toThrow(
      'The login "root" already exists for this whole server',
    );
    expect(await schemasLike(`${id}%`)).toBe(0);
  });
});

it('a database with tables of something else is left alone', async () => {
  const id = `t${randomBytes(5).toString('hex')}`;
  await shop.admin.query(`CREATE DATABASE \`${id}\`; CREATE TABLE \`${id}\`.orders (id int)`);
  const users = { DB_USER: `${id}_app`, DB_MIGRATOR_USER: `${id}_migrator`, DB_MAINTENANCE_USER: `${id}_maint` };
  const settings = withSettings({ APP_NAME: id, DB_NAME: id, ...users });
  await expect(createDatabase(shop.admin, settings)).rejects.toThrow(
    `Something else already uses the database "${id}"`,
  );
  const [accounts] = await shop.admin.query('SELECT user FROM mysql.user WHERE user LIKE ?', [`${id}%`]);
  expect(accounts).toEqual([]);
  await shop.admin.query(`DROP DATABASE \`${id}\``);
});

describe('logins', () => {
  const thisPlace = async () => {
    const [rows] = await shop.admin.query("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS name");
    return (rows as { name: string }[])[0]?.name ?? '';
  };
  const addressesOf = async (pattern: string) => {
    const [rows] = await shop.admin.query('SELECT host AS name FROM mysql.user WHERE user LIKE ?', [pattern]);
    return (rows as { name: string }[]).map(({ name }) => name);
  };

  it('can be created again, for example with new passwords', async () => {
    await createDatabase(shop.admin, withSettings({ DB_PASSWORD: 'a-new-password' }));
    await expect(canLogIn()).rejects.toThrow(/^MySQL on \S+:\d+ can't be used: Access denied for user .*\nIs Docker/);
    await createDatabase(shop.admin, shop.config);
    expect(await canLogIn()).toEqual([{ works: 1 }]);
  });

  it('get a new password for every address they work from [ISO 5.17]', async () => {
    await createDatabase(shop.admin, shop.config, await thisPlace());
    await createDatabase(shop.admin, withSettings({ DB_PASSWORD: 'a-new-password' }));
    await expect(canLogIn()).rejects.toThrow('Access denied');
    await createDatabase(shop.admin, shop.config);
    expect(await canLogIn()).toEqual([{ works: 1 }]);
  });

  it('only work from the server itself when MySQL runs there, whatever MySQL calls it [ISO 8.20]', async () => {
    const id = `t${randomBytes(5).toString('hex')}`;
    const users = { DB_USER: `${id}_app`, DB_MIGRATOR_USER: `${id}_migrator`, DB_MAINTENANCE_USER: `${id}_maint` };
    const settings = withSettings({ APP_NAME: id, DB_NAME: id, ...users });
    const server = { ...settings, deployed: true, db: { ...settings.db, sameMachine: true } };
    await createDatabase(shop.admin, server);
    expect(await addressesOf(`${id}%`)).toEqual(Array(3).fill(await thisPlace()));
    expect(await withDatabase(server, 'app', (db) => db.query('SELECT 1 AS works'))).toEqual([{ works: 1 }]);
    const { name, auditName, trashName } = server.db;
    await shop.admin.query([name, auditName, trashName].map((schema) => `DROP DATABASE \`${schema}\``).join(';'));
  });
});

describe('settings of another environment', () => {
  it.each(['app', 'migrator', 'maintenance'] as const)(
    'do not open this database, whichever login is used (%s)',
    async (login) => {
      const local = withSettings({ APP_ENV: 'local' });
      await expect(openDatabase(local, login)).rejects.toThrow(/belongs to "t\w+:test", .* for "t\w+:local"/);
    },
  );

  it('do not run SQL files on it', async () => {
    const local = withSettings({ APP_ENV: 'local' });
    const run = withDatabase(shop.config, 'migrator', (db) =>
      migrationStatus({ db, config: local, directory: 'migrations' }),
    );
    await expect(run).rejects.toThrow(/belongs to/);
  });

  it('open a database from before this was written down, and then it belongs to them', async () => {
    const { auditName } = shop.config.db;
    await shop.admin.query(`DROP TABLE ${auditName}.database_owner`);
    expect(await canLogIn()).toEqual([{ works: 1 }]);
    await withDatabase(shop.config, 'migrator', (db) =>
      migrationStatus({ db, config: shop.config, directory: 'migrations' }),
    );
    const [rows] = await shop.admin.query(`SELECT name FROM ${auditName}.database_owner`);
    expect(rows).toEqual([{ name: `${shop.config.app.name}:test` }]);
  });
});
