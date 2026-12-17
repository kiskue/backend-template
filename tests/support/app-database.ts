import type { DataSource, FindOptionsWhere } from 'typeorm';
import { ENTITIES } from '../../src/app/entities.js';
import { AuditLog } from '../../src/modules/audit/audit-log.entity.js';
import { AuditSubscriber } from '../../src/modules/audit/audit.subscriber.js';
import { useEncryptionKeys } from '../../src/platform/db/columns.js';
import { openDataSource } from '../../src/platform/db/data-source.js';
import type { EntityClass } from '../../src/platform/db/policy.js';
import { createTestDatabase, type TestDatabase } from './database.js';

export interface AppDatabase extends TestDatabase {
  /** Connected exactly like the running app: restricted login, audit trail on. */
  db: DataSource;
  /** The history, oldest first. */
  history(where?: FindOptionsWhere<AuditLog>): Promise<AuditLog[]>;
}

/** A test database with the project's tables, plus any extra ones a test needs. */
export async function createAppDatabase(
  extra: EntityClass[] = [],
  env: Record<string, string> = {},
): Promise<AppDatabase> {
  const database = await createTestDatabase(env);
  const entities = [...ENTITIES, ...extra];
  useEncryptionKeys(database.config.secrets.encryption);
  const migrator = await openDataSource(database.config, 'migrator', { entities });
  await migrator.synchronize();
  await migrator.destroy();
  const db = await openDataSource(database.config, 'app', { entities, subscribers: [new AuditSubscriber()] });
  return {
    ...database,
    db,
    history: (where = {}) => db.getRepository(AuditLog).find({ where, order: { seq: 'ASC' } }),
    async drop() {
      await db.destroy();
      await database.drop();
    },
  };
}
