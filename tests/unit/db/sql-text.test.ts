import { describe, expect, it } from 'vitest';
import { findDeletions, isDataChange, splitSql } from '../../../src/platform/db/schema/sql-text.js';

describe('splitSql', () => {
  it('ignores semicolons inside quotes, names and comments', () => {
    const sql = `-- first; comment
      INSERT INTO a VALUES ('x;y', "it's; \\"ok\\"", 'it''s;');
      /* a;b */ ALTER TABLE \`we;ird\` ADD c int; # last;
      SELECT 5--1;`;
    expect(splitSql(sql)).toEqual([
      `INSERT INTO a VALUES ('x;y', "it's; \\"ok\\"", 'it''s;')`,
      'ALTER TABLE `we;ird` ADD c int',
      'SELECT 5--1',
    ]);
  });

  it('refuses code hidden in comments and quotes that never close', () => {
    expect(() => splitSql('/*!50000 DROP TABLE users */;')).toThrow(/not allowed/);
    expect(() => splitSql("INSERT INTO a VALUES ('x);")).toThrow(/never closed/);
  });
});

describe('findDeletions [ISO 8.10] [ISO 8.32]', () => {
  it.each([
    ['DROP TABLE `items`', ['items']],
    ['drop table if exists a, `app`.`b`', ['a', 'b']],
    ['ALTER TABLE `items` DROP COLUMN `nickname`', ['items.nickname']],
    ['ALTER TABLE items DROP nickname, ADD x int, DROP COLUMN `Other`', ['items.nickname', 'items.Other']],
    ['ALTER TABLE items DROP `index`', ['items.index']],
    ['RENAME TABLE `items` TO `{{trash}}`.`{{stamp}}_items`', ['items']],
    ['ALTER TABLE items RENAME TO things', ['items']],
    ['ALTER TABLE items RENAME COLUMN a TO b', ['items.a']],
    ['ALTER TABLE items CHANGE a b int', ['items.a']],
    ['TRUNCATE items', ['items:rows']],
    ['DELETE FROM items WHERE id = 1', ['items:rows']],
    ['DELETE LOW_PRIORITY FROM `app`.`items`', ['items:rows']],
    ['DELETE a.*, b FROM a JOIN b ON a.id = b.id', ['a:rows', 'b:rows']],
    ['DELETE FROM a, b USING a JOIN b ON a.id = b.id', ['a:rows', 'b:rows']],
    [
      'WITH RECURSIVE old (id) AS (SELECT id FROM x), y AS (SELECT 1) DELETE FROM items WHERE id IN (1)',
      ['items:rows'],
    ],
    ['REPLACE items SET id = 1', ['items:rows']],
    ['ALTER TABLE items DROP PARTITION p1', ['items:rows']],
    ['ALTER TABLE items TRUNCATE PARTITION p1', ['items:rows']],
    ['ALTER TABLE items EXCHANGE PARTITION p1 WITH TABLE x', ['items:rows']],
    ['ALTER TABLE items DISCARD TABLESPACE', ['items:rows']],
    ['ALTER TABLE items RENAME things', ['items']],
    ['ALTER TABLE items RENAME AS `index`', ['items']],
  ])('finds what is removed by %s', (sql, expected) => {
    expect(findDeletions(sql)).toEqual(expected);
  });

  it.each([
    'CREATE TABLE `items` (`id` int)',
    "ALTER TABLE items ADD note varchar(50) DEFAULT 'DROP COLUMN x'",
    'ALTER TABLE items DROP INDEX a, DROP FOREIGN KEY b, DROP PRIMARY KEY',
    'ALTER TABLE items ALTER a DROP DEFAULT',
    'ALTER TABLE items CHANGE `a` `a` varchar(20)',
    'ALTER TABLE items RENAME INDEX a TO b',
    'ALTER TABLE items RENAME KEY a TO b',
    'DROP INDEX a ON items',
    "UPDATE items SET note = 'DELETE FROM x'",
    'WITH x AS (SELECT 1) UPDATE items SET a = 1',
    'INSERT INTO items SELECT * FROM old',
    'SET @x = 1',
    'DO SLEEP(1)',
  ])('accepts %s', (sql) => {
    expect(findDeletions(sql)).toEqual([]);
  });

  it.each([
    'DROP DATABASE app',
    'CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET x = 1',
    'DROP USER x',
    // These could hide a deletion, or end the transaction in which db:migrate saves a change.
    "PREPARE x FROM 'DROP TABLE items'",
    'EXECUTE x',
    'CALL cleanup()',
    'COMMIT',
    'ALTER DATABASE app CHARACTER SET ascii',
    'DELIMITER //',
    'something else',
  ])('refuses %s', (sql) => {
    expect(() => findDeletions(sql)).toThrow(/can't be used/);
  });
});

it('only changes of rows can be undone before they are saved', () => {
  const changes = ['INSERT INTO a VALUES (1)', '-- why\nupdate a SET b = 1', 'WITH x AS (SELECT 1) DELETE FROM a'];
  expect(changes.map(isDataChange)).toEqual([true, true, true]);
  expect(['CREATE TABLE a AS SELECT 1', 'ALTER TABLE a ADD b int', 'SELECT 1'].map(isDataChange)).not.toContain(true);
});
