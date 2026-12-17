import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Column, type ColumnOptions, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import type { Prompter } from '../../src/platform/cli/prompt.js';
import type { AppConfig } from '../../src/platform/config/config.js';
import { BaseEntity } from '../../src/platform/db/base-entity.js';
import { UUID } from '../../src/platform/db/columns.js';
import { openDataSource } from '../../src/platform/db/data-source.js';
import type { EntityClass } from '../../src/platform/db/policy.js';
import type { SyncOptions } from '../../src/platform/db/schema/sync.js';

/** Builds an entity class on the spot, so a test can describe "the code" before and after a change. */
export function table(
  name: string,
  columns: Record<string, ColumnOptions>,
  more: { index?: string[][]; links?: Record<string, EntityClass>; required?: boolean } = {},
): EntityClass<BaseEntity> {
  class Table extends BaseEntity {}
  Entity(name)(Table);
  for (const [property, options] of Object.entries(columns)) Column(options)(Table.prototype, property);
  for (const fields of more.index ?? []) Index(fields)(Table);
  for (const [property, target] of Object.entries(more.links ?? {})) {
    Column({ ...UUID, nullable: !more.required })(Table.prototype, `${property}Id`);
    ManyToOne(() => target)(Table.prototype, property);
    JoinColumn({ name: `${property}Id` })(Table.prototype, property);
  }
  return Table;
}

export const text = (length: number, more: ColumnOptions = {}): ColumnOptions => ({ type: 'varchar', length, ...more });

/** Answers questions from a list. `null` stands for a deploy script, where nobody can answer. */
export function person(answers: { yes?: RegExp; types?: string[] } | null) {
  const questions: string[] = [];
  const prompter: Prompter = {
    interactive: answers !== null,
    confirm(question) {
      questions.push(question);
      return Promise.resolve(answers?.yes?.test(question) ?? false);
    },
    typeName(question, expected) {
      questions.push(question);
      return Promise.resolve(answers?.types?.includes(expected) ?? false);
    },
  };
  return { prompter, questions };
}

/** One developer's checkout: a database plus a migrations folder. */
export function workspace(config: AppConfig) {
  const directory = mkdtempSync(join(tmpdir(), 'migrations-'));
  const printed: string[] = [];
  return {
    directory,
    printed,
    files: () => readdirSync(directory).sort(),
    read: (name: string) => readFileSync(join(directory, name), 'utf8'),
    /** Runs `work` as if the code contained exactly these tables. */
    async withCode<T>(entities: EntityClass[], work: (options: SyncOptions) => Promise<T>): Promise<T> {
      const db = await openDataSource(config, 'migrator', { entities });
      const { prompter } = person(null);
      try {
        return await work({ db, config, directory, prompter, print: (line) => printed.push(line), appliedBy: 'test' });
      } finally {
        await db.destroy();
      }
    },
  };
}
