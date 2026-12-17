import type { DataSource } from 'typeorm';
import { AuditSubscriber } from '../modules/audit/audit.subscriber.js';
import type { AppConfig } from '../platform/config/config.js';
import { useEncryptionKeys } from '../platform/db/columns.js';
import { type LoginName, openDataSource } from '../platform/db/data-source.js';
import { checkOwner } from '../platform/db/owner.js';
import { ENTITIES } from './entities.js';

/** Connects to the project's database with one of its three logins. Refuses a database that isn't its own. */
export async function openDatabase(config: AppConfig, login: LoginName): Promise<DataSource> {
  useEncryptionKeys(config.secrets.encryption);
  const db = await openDataSource(config, login, { entities: ENTITIES, subscribers: [new AuditSubscriber()] });
  try {
    await checkOwner(db, config);
    return db;
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

/** Opens a connection for one piece of work and always closes it. */
export async function withDatabase<T>(
  config: AppConfig,
  login: LoginName,
  work: (db: DataSource) => Promise<T>,
): Promise<T> {
  const db = await openDatabase(config, login);
  try {
    return await work(db);
  } finally {
    await db.destroy();
  }
}
