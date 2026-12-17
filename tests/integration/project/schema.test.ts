import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENTITIES } from '../../../src/app/entities.js';
import { openDataSource } from '../../../src/platform/db/data-source.js';
import { runMigrations } from '../../../src/platform/db/schema/migrations.js';
import { compareSchema } from '../../../src/platform/db/schema/sync.js';
import { createTestDatabase, type TestDatabase } from '../../support/database.js';
import { person } from '../../support/schema.js';

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.drop());

describe('migrations/ [ISO 8.32]', () => {
  it('builds a database with everything the code needs. Run "npm run db:sync" after changing a table', async () => {
    const { config } = database;
    const db = await openDataSource(config, 'migrator', { entities: ENTITIES });
    try {
      const { prompter } = person(null);
      const options = { db, config, directory: 'migrations', prompter, print: () => undefined, appliedBy: 'test' };
      await runMigrations({ ...options, acceptDeclared: true });
      expect((await compareSchema({ db, config })).missing).toEqual([]);
    } finally {
      await db.destroy();
    }
  });
});
