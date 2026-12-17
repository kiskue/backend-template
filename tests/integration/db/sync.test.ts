import { Check, type ColumnOptions } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EntityClass } from '../../../src/platform/db/policy.js';
import { migrationStatus } from '../../../src/platform/db/schema/migrations.js';
import { compareSchema, syncDatabase, type SyncOptions } from '../../../src/platform/db/schema/sync.js';
import { purgeTrash } from '../../../src/platform/db/schema/trash.js';
import { openDataSource } from '../../../src/platform/db/data-source.js';
import { createTestDatabase, type TestDatabase } from '../../support/database.js';
import { person, table, text, workspace } from '../../support/schema.js';

let database: TestDatabase;
let pc: ReturnType<typeof workspace>;

beforeAll(async () => {
  database = await createTestDatabase();
});
beforeEach(async () => {
  await database.clean();
  pc = workspace(database.config);
});
afterAll(() => database.drop());

const sync = (code: EntityClass[], options: Partial<SyncOptions> = {}) =>
  pc.withCode(code, (defaults) => syncDatabase({ ...defaults, ...options }));
const rows = async <Row = Record<string, unknown>>(sql: string) => (await database.admin.query(sql))[0] as Row[];
const addItems = (...names: string[]) =>
  Promise.all(names.map((name) => database.admin.query('INSERT INTO items (id, name) VALUES (UUID(), ?)', [name])));
const columnsOf = async (name: string) =>
  (await rows<{ Field: string }>(`SHOW COLUMNS FROM ${name}`)).map((row) => row.Field);
const trash = async () => {
  const found = await rows<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = '${database.config.db.trashName}'`,
  );
  return found.map((row) => row.name);
};

const items = table('items', { name: text(50) });

describe('db:sync adds without asking', () => {
  it('creates a table, then a column, and saves each as an SQL file', async () => {
    const { prompter, questions } = person({});
    const first = await sync([items], { prompter });
    expect(first.files).toEqual([expect.stringMatching(/^\d{14}_create-items\.sql$/)]);
    await addItems('Peña');

    const withMore = table('items', { name: text(50), note: text(100, { nullable: true }) }, { index: [['name']] });
    const second = await sync([withMore], { prompter });
    expect(second.files).toEqual([expect.stringMatching(/_change-items\.sql$/)]);
    expect(await rows('SELECT name, note FROM items')).toEqual([{ name: 'Peña', note: null }]);

    expect((await sync([withMore], { prompter })).files).toEqual([]);
    expect(pc.files()).toHaveLength(2);
    expect(questions).toEqual([]);
  });

  it('makes a column larger in place and keeps every value and index', async () => {
    const small = table('items', { name: text(50, { unique: true }) });
    const large = table('items', { name: text(200, { unique: true }) });
    await sync([small]);
    await addItems('one', 'two');
    const { files } = await sync([large]);
    expect(pc.read(files[0] ?? '')).not.toMatch(/DROP/);
    expect(await rows('SELECT name FROM items ORDER BY name')).toEqual([{ name: 'one' }, { name: 'two' }]);
    await expect(addItems('one')).rejects.toThrow(/Duplicate/);
  });

  it('links tables and stores text with the full character set', async () => {
    const shops = table('shops', { name: text(50) });
    await sync([shops, table('items', { name: text(50) }, { links: { shop: shops } })]);
    const [created] = await rows<{ 'Create Table': string }>('SHOW CREATE TABLE items');
    expect(created?.['Create Table']).toMatch(/utf8mb4_0900_ai_ci/);
    expect(created?.['Create Table']).toMatch(/FOREIGN KEY \(`shopId`\) REFERENCES `shops`/);
  });
});

describe('db:sync asks first', () => {
  it('stops when existing rows do not fit, and says how many', async () => {
    await sync([table('items', { name: text(200) })]);
    await addItems('short', 'much too long', 'also too long');
    const { prompter } = person({ yes: /./ });
    await expect(sync([table('items', { name: text(5) })], { prompter })).rejects.toThrow(
      /2 rows don't fit varchar\(5\)/,
    );
    expect(await rows('SELECT name FROM items')).toHaveLength(3);
    expect(pc.files()).toHaveLength(1);
  });

  it('makes a column smaller only after a yes', async () => {
    await sync([table('items', { name: text(200) })]);
    await addItems('short');
    const smaller = table('items', { name: text(20) });
    await expect(sync([smaller], { prompter: person({}).prompter })).rejects.toThrow('Stopped. Nothing was changed');
    expect(pc.files()).toHaveLength(1);
    const { prompter, questions } = person({ yes: /changes from varchar\(200\) to varchar\(20\)/ });
    await sync([smaller], { prompter });
    expect(questions).toHaveLength(1);
    expect(await rows('SELECT name FROM items')).toEqual([{ name: 'short' }]);
  });

  it('asks before a required column without a default fills old rows with nothing, here or on a server', async () => {
    await sync([items]);
    const withSku = table('items', { name: text(50), sku: text(20) });
    for (const here of ['0 rows here', '1 row here']) {
      const { prompter, questions } = person({});
      await expect(sync([withSku], { prompter })).rejects.toThrow(/Stopped/);
      expect(questions[0]).toMatch(/items\.sku is required and has no default/);
      expect(questions[0]).toContain(here);
      await addItems('old');
    }
    await expect(sync([withSku])).rejects.toThrow(/Add --yes to agree/);
  });

  it('warns that a required link stops the deploy halfway on a server that has rows', async () => {
    const shops = table('shops', { name: text(50) });
    const linked = table('items', { name: text(50) }, { links: { shop: shops }, required: true });
    await sync([shops, items]);
    const { prompter, questions } = person({});
    await expect(sync([shops, linked], { prompter })).rejects.toThrow(/Stopped/);
    expect(questions[0]).toMatch(/must point to another table, so on a server where items has rows the deploy stops/);
    await addItems('old');
    await expect(sync([shops, linked])).rejects.toThrow(/Nothing was changed[\s\S]*1 row here can't/);
  });

  it.each([
    [
      'decimal(10, 2) to decimal(10, 0)',
      { type: 'decimal', precision: 10, scale: 2 },
      { type: 'decimal', precision: 10, scale: 0 },
    ],
    ['decimal(10, 2) to int', { type: 'decimal', precision: 10, scale: 2 }, { type: 'int' }],
    ['datetime(3) to datetime', { type: 'datetime', precision: 3 }, { type: 'datetime', precision: 0 }],
    ['datetime(3) to date', { type: 'datetime', precision: 3 }, { type: 'date' }],
  ] as [string, ColumnOptions, ColumnOptions][])(
    'says that a server rounds without an error for %s, and lets the deploy ask',
    async (what, from, to) => {
      await sync([table('items', { price: { ...from, nullable: true } })]);
      const { prompter, questions } = person({ yes: /./ });
      const { files } = await sync([table('items', { price: { ...to, nullable: true } })], { prompter });
      expect(questions).toHaveLength(1);
      expect(questions[0]).toContain(`items.price changes from ${what}`);
      expect(questions[0]).toContain("MySQL rounds or cuts values that don't, without an error");
      expect(pc.read(files[0] ?? '')).toContain('-- deletes: items.price:values');
      const status = await pc.withCode([], (options) => migrationStatus(options));
      expect(status.pending).toEqual([]);
    },
  );

  it.each([
    ['varchar(50) to varchar(20)', text(50), text(20)],
    ['int to smallint', { type: 'int' }, { type: 'smallint' }],
    [
      'decimal(10, 2) to decimal(5, 2)',
      { type: 'decimal', precision: 10, scale: 2 },
      { type: 'decimal', precision: 5, scale: 2 },
    ],
  ] as [string, ColumnOptions, ColumnOptions][])('says that nothing is lost for %s', async (what, from, to) => {
    await sync([table('items', { size: { ...from, nullable: true } })]);
    const { prompter, questions } = person({ yes: /./ });
    const { files } = await sync([table('items', { size: { ...to, nullable: true } })], { prompter });
    expect(questions).toEqual([expect.stringContaining(`items.size changes from ${what}. Every row here fits`)]);
    expect(questions[0]).toContain('the deploy stops there and nothing is lost');
    expect(pc.read(files[0] ?? '')).not.toContain('deletes');
  });

  it('refuses a unique index while values repeat', async () => {
    await sync([items]);
    await addItems('same', 'same');
    await expect(sync([table('items', { name: text(50, { unique: true }) })])).rejects.toThrow(/appear more than once/);
  });
});

describe('db:sync and renames', () => {
  const before = table('items', { name: text(50), nickname: text(20, { nullable: true }) });
  const after = table('items', { name: text(50), displayName: text(20, { nullable: true }) });
  const fill = () => database.admin.query("INSERT INTO items (id, name, nickname) VALUES (UUID(), 'a', 'Bob')");

  it('keeps the data when the answer is yes', async () => {
    await sync([before]);
    await fill();
    const { prompter, questions } = person({ yes: /items\.nickname renamed to displayName/ });
    const { files } = await sync([after], { prompter });
    expect(await rows('SELECT name, displayName FROM items')).toEqual([{ name: 'a', displayName: 'Bob' }]);
    expect(pc.read(files[0] ?? '')).toContain('-- deletes: items.nickname');
    expect(questions[0]).toContain('the version that runs on a server fails until the new one is live');
  });

  it('adds the new column and keeps the old one when the answer is no', async () => {
    await sync([before]);
    await fill();
    const { kept } = await sync([after], { prompter: person({}).prompter });
    expect(kept).toEqual(['items.nickname']);
    expect(await rows('SELECT nickname, displayName FROM items')).toEqual([{ nickname: 'Bob', displayName: null }]);
  });

  it('can rename a whole table', async () => {
    await sync([before]);
    await fill();
    const things = table('things', { name: text(50), nickname: text(20, { nullable: true }) });
    await sync([things], { prompter: person({ yes: /table items renamed to things/ }).prompter });
    expect(await rows('SELECT name FROM things')).toEqual([{ name: 'a' }]);
    expect(await trash()).toEqual([]);
  });
});

describe('db:sync deletes only after the exact name is typed [ISO 8.10]', () => {
  const withNote = table('items', { name: text(50), note: text(50) });
  const fill = () => database.admin.query("INSERT INTO items (id, name, note) VALUES ('1', 'a', 'keep me')");

  it('keeps a column by default and makes it optional, so the new code can add rows', async () => {
    await sync([withNote]);
    await fill();
    const { prompter, questions } = person({ yes: /./, types: ['note', 'items'] });
    const { kept } = await sync([items], { prompter });
    expect(questions).toEqual([expect.stringMatching(/Type items\.note to delete it/)]);
    expect(kept).toEqual(['items.note']);
    await addItems('new');
    expect(await rows('SELECT note FROM items ORDER BY name')).toEqual([{ note: 'keep me' }, { note: null }]);
    expect(await pc.withCode([items], compareSchema)).toEqual({ missing: [], unused: ['items.note'] });
  });

  it('deletes a column and keeps a copy for 30 days', async () => {
    await sync([withNote]);
    await fill();
    const { files } = await sync([items], { prompter: person({ types: ['items.note'] }).prompter });
    expect(pc.read(files[0] ?? '')).toContain('-- deletes: items.note');
    expect(await columnsOf('items')).not.toContain('note');
    const [copy = ''] = await trash();
    expect(copy).toMatch(/^\d{8}_\d{6}_items__note$/);
    expect(await rows(`SELECT * FROM ${database.config.db.trashName}.${copy}`)).toEqual([{ id: '1', note: 'keep me' }]);

    const maintenance = await openDataSource(database.config, 'maintenance', { entities: [] });
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
    expect(await purgeTrash(maintenance, database.config, inDays(29))).toEqual([]);
    expect(await purgeTrash(maintenance, database.config, inDays(31))).toEqual([copy]);
    await maintenance.destroy();
    expect(await trash()).toEqual([]);
  });

  it('moves a table to the trash, but not while another one points to it', async () => {
    const shops = table('shops', { name: text(50) });
    const linked = table('items', { name: text(50) }, { links: { shop: shops } });
    await sync([shops, linked]);
    await database.admin.query("INSERT INTO shops (id, name) VALUES ('s', 'Main')");

    const stillUsed = table('items', {
      name: text(50),
      shopId: { type: 'char', length: 36, charset: 'ascii', collation: 'ascii_bin', nullable: true },
    });
    await sync([stillUsed, shops]);
    const { prompter } = person({ types: ['shops', 'items'] });
    await sync([stillUsed], { prompter });
    expect(await trash()).toEqual([expect.stringMatching(/_shops$/)]);

    await sync([shops, linked], { prompter: person({}).prompter });
    const result = await sync([table('other', { code: text(5) })], { prompter: person({ types: ['shops'] }).prompter });
    expect(result.kept.sort()).toEqual(['items', 'shops']);
    expect(pc.printed.join('\n')).toMatch(/shops can't be deleted yet, because items still points to it/);
  });

  it('deletes nothing when nobody can answer, unless the exact name is given', async () => {
    await sync([withNote]);
    await fill();
    expect((await sync([items], { yes: true, deletes: ['note', 'items'] })).kept).toEqual(['items.note']);
    expect(await columnsOf('items')).toContain('note');
    await sync([items], { deletes: ['items.note'] });
    expect(await columnsOf('items')).not.toContain('note');
  });
});

describe('db:sync notices what TypeORM does not compare', () => {
  it('another way to compare text', async () => {
    const same = { type: 'varchar', length: 50, default: 'a' } as const;
    await sync([table('items', { code: same })]);
    await database.admin.query("INSERT INTO items (id, code) VALUES ('1', 'evt_a')");
    const exact = table('items', { code: { ...same, charset: 'ascii', collation: 'ascii_bin' } });
    expect((await pc.withCode([exact], compareSchema)).missing).toEqual([
      'column items.code becomes varchar(50), compared as ascii_bin, required',
    ]);
    const { prompter, questions } = person({ yes: /./ });
    await sync([exact], { prompter });
    expect(questions).toEqual([expect.stringContaining('compares text as ascii_bin instead of utf8mb4_0900_ai_ci')]);
    expect(await rows("SELECT code FROM items WHERE code = 'EVT_A'")).toEqual([]);
    expect(await rows('SHOW COLUMNS FROM items LIKE "code"')).toMatchObject([{ Default: 'a', Null: 'NO' }]);
    expect(await pc.withCode([exact], compareSchema)).toEqual({ missing: [], unused: [] });
    await sync([table('items', { code: same })], { yes: true });
    expect(await rows("SELECT code FROM items WHERE code = 'EVT_A'")).toEqual([{ code: 'evt_a' }]);
  });

  it('another order of the columns in an index', async () => {
    const columns = { name: text(50), size: text(5) };
    const order = async () =>
      (await rows<{ Key_name: string; Column_name: string }>('SHOW INDEX FROM items'))
        .filter((row) => row.Key_name !== 'PRIMARY')
        .map((row) => row.Column_name);
    await sync([table('items', columns, { index: [['name', 'size']] })]);
    expect(await order()).toEqual(['name', 'size']);
    const turned = table('items', columns, { index: [['size', 'name']] });
    await sync([turned]);
    expect(await order()).toEqual(['size', 'name']);
    expect((await sync([turned])).files).toEqual([]);
  });

  it('what it can not keep equal, and says so before it changes anything', async () => {
    const twice = { type: 'int', asExpression: 'price * 2', generatedType: 'STORED' } as const;
    const generated = table('items', { price: { type: 'int' }, twice });
    const checked = table('shops', { size: { type: 'int' } });
    Check('size > 0')(checked);
    await expect(sync([generated, checked])).rejects.toThrow(/items\.twice is generated[\s\S]*shops has a @Check/);
    expect(pc.files()).toEqual([]);
  });
});

describe('db:sync on servers and with a team', () => {
  it('only compares when asked to check', async () => {
    expect(await pc.withCode([items], compareSchema)).toEqual({ missing: ['new table items'], unused: [] });
    expect(pc.files()).toEqual([]);
    await expect(rows('SELECT 1 FROM items')).rejects.toThrow(/doesn't exist/);
  });

  it.each(['dev', 'staging', 'production'] as const)('refuses to change anything on %s [ISO 8.31]', async (env) => {
    const config = { ...database.config, deployed: true, app: { ...database.config.app, env } };
    await expect(sync([items], { config })).rejects.toThrow(/only compares/);
  });

  it('runs files from teammates before comparing', async () => {
    await sync([items]);
    const other = await createTestDatabase();
    try {
      const db = await openDataSource(other.config, 'migrator', { entities: [items] });
      const { prompter } = person({});
      const options = {
        db,
        config: other.config,
        directory: pc.directory,
        prompter,
        print: () => undefined,
        appliedBy: 'b',
      };
      expect((await syncDatabase(options)).files).toEqual([]);
      await db.destroy();
      expect((await other.admin.query('SELECT * FROM items'))[0]).toEqual([]);
    } finally {
      await other.drop();
    }
  });

  it('keeps the file and the database equal when a statement fails halfway', async () => {
    const shops = table('shops', { name: text(50) });
    const code = [
      table('items', { name: text(50), note: text(9, { nullable: true }) }, { links: { shop: shops } }),
      shops,
    ];
    await sync([
      table('items', {
        name: text(50),
        shopId: { type: 'char', length: 36, charset: 'ascii', collation: 'ascii_bin', nullable: true },
      }),
    ]);
    await database.admin.query("INSERT INTO items (id, name, shopId) VALUES ('1', 'a', 'no such shop')");
    await expect(sync(code)).rejects.toThrow(/keeps the 2 statement\(s\) that worked/);
    expect(pc.read(pc.files()[1] ?? '')).not.toContain('FOREIGN KEY');
    await database.admin.query('UPDATE items SET shopId = NULL');
    await sync(code);
    expect(await pc.withCode(code, compareSchema)).toEqual({ missing: [], unused: [] });
    expect(pc.files()).toHaveLength(3);
  });
});
