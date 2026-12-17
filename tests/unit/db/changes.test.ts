import { describe, expect, it } from 'vitest';
import { parseChanges, parseDefinition, tableLabel } from '../../../src/platform/db/schema/changes.js';

const sqlOf = (statements: string[], unique = false) =>
  parseChanges(statements, () => ({ unique, columns: '`name`' })).map((change) => change.sql);

describe('parseChanges', () => {
  it('turns "drop and add again" into one change that keeps the data', () => {
    expect(
      sqlOf([
        'DROP INDEX `IDX_1` ON `items`',
        'ALTER TABLE `items` DROP COLUMN `name`',
        'ALTER TABLE `items` ADD `name` varchar(200) NOT NULL',
        'CREATE INDEX `IDX_1` ON `items` (`name`)',
      ]),
    ).toEqual(['ALTER TABLE `items` MODIFY COLUMN `name` varchar(200) NOT NULL']);
  });

  it('keeps both index statements when the index itself changed', () => {
    const statements = ['DROP INDEX `IDX_1` ON `items`', 'CREATE UNIQUE INDEX `IDX_1` ON `items` (`name`)'];
    expect(sqlOf(statements)).toEqual(statements);
  });

  it('does not mix up the same column name in two tables', () => {
    const statements = ['ALTER TABLE `a` DROP COLUMN `name`', 'ALTER TABLE `b` ADD `name` int NULL'];
    expect(sqlOf(statements)).toEqual(statements);
  });

  it('gives new tables the full character set and marks unknown statements', () => {
    const [table, unknown] = parseChanges([
      'CREATE TABLE `a` (`id` char(36) CHARACTER SET "ascii" COLLATE "ascii_bin" NOT NULL) ENGINE=InnoDB',
      'ALTER TABLE `a` DROP PRIMARY KEY, ADD PRIMARY KEY (`b`)',
    ]);
    expect(table?.sql).toContain('CHARACTER SET ascii COLLATE ascii_bin');
    expect(table?.sql).toMatch(/ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci$/);
    expect(unknown?.kind).toBe('other');
  });

  it('writes one column per line', () => {
    const sql =
      "CREATE TABLE `a` (`id` int NOT NULL, `kind` enum ('x, y', 'z') NULL, INDEX `i` (`id`, `kind`)) ENGINE=InnoDB";
    expect(parseChanges([sql])[0]?.sql.split('\n')).toEqual([
      'CREATE TABLE `a` (',
      '  `id` int NOT NULL,',
      "  `kind` enum ('x, y', 'z') NULL,",
      '  INDEX `i` (`id`, `kind`)',
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci',
    ]);
  });

  it('names tables for people', () => {
    expect([tableLabel('`items`'), tableLabel('`{{audit}}`.`audit_logs`')]).toEqual(['items', 'audit_logs']);
  });
});

describe('parseDefinition', () => {
  it.each([
    ["varchar(20) NOT NULL DEFAULT 'NOT NULL'", { type: 'varchar', args: ['20'], nullable: false, hasDefault: true }],
    ["varchar(20) NULL COMMENT 'DEFAULT'", { type: 'varchar', nullable: true, hasDefault: false }],
    ["enum ('a', 'it''s', 'x)y') NOT NULL", { type: 'enum', args: ['a', "it''s", 'x)y'], nullable: false }],
    ['decimal(10,2) unsigned NULL', { type: 'decimal', args: ['10', '2'], unsigned: true }],
    ['bigint NOT NULL AUTO_INCREMENT', { type: 'bigint', args: [], hasDefault: true }],
    ['datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)', { type: 'datetime', args: ['3'], hasDefault: true }],
  ])('reads %s', (text, expected) => {
    expect(parseDefinition(text)).toMatchObject(expected);
  });
});
