import { randomBytes } from 'node:crypto';
import mysql, { type Connection } from 'mysql2/promise';
import { inject } from 'vitest';
import type { AppConfig } from '../../src/platform/config/config.js';
import { createDatabase } from '../../src/platform/db/logins.js';
import { TEST_ENV, testConfig } from './config.js';

export interface TestDatabase {
  config: AppConfig;
  /** The same settings, for tests that start a real process. */
  env: Record<string, string>;
  /** Full rights, for preparing data and for checking what is really stored. */
  admin: Connection;
  /** Drops every table. Much faster than creating new schemas and logins for each test. */
  clean(): Promise<void>;
  drop(): Promise<void>;
}

/** Gives a test file its own three schemas, three logins and Redis prefix, so files can run side by side. */
export async function createTestDatabase(env: Record<string, string> = {}): Promise<TestDatabase> {
  const { mysql: server, redisUrl, keysDir } = inject('servers');
  const id = `t${randomBytes(5).toString('hex')}`;
  const settings = {
    APP_NAME: id,
    DB_HOST: server.host,
    DB_PORT: String(server.port),
    DB_NAME: id,
    DB_USER: `${id}_app`,
    DB_PASSWORD: 'app-login',
    DB_MIGRATOR_USER: `${id}_migrator`,
    DB_MIGRATOR_PASSWORD: 'migrator-login',
    DB_MAINTENANCE_USER: `${id}_maint`,
    DB_MAINTENANCE_PASSWORD: 'maintenance-login',
    REDIS_URL: redisUrl,
    JWT_KEYS_DIR: keysDir,
    ...env,
  };
  const config = testConfig(settings);
  const admin = await mysql.createConnection({
    host: server.host,
    port: server.port,
    user: 'root',
    password: server.rootPassword,
    multipleStatements: true,
    charset: 'utf8mb4_0900_ai_ci',
    timezone: 'Z',
    allowPublicKeyRetrieval: true,
  });
  await createDatabase(admin, config);
  await admin.query(`USE \`${id}\``);
  const schemas = [config.db.name, config.db.auditName, config.db.trashName];
  return {
    config,
    env: { ...TEST_ENV, ...settings },
    admin,
    async clean() {
      const [rows] = await admin.query(
        'SELECT CONCAT("`", table_schema, "`.`", table_name, "`") AS path FROM information_schema.tables WHERE table_schema IN (?)',
        [schemas],
      );
      const paths = (rows as { path: string }[]).map((row) => row.path);
      if (paths.length > 0) {
        await admin.query(`SET foreign_key_checks = 0; DROP TABLE ${paths.join(', ')}; SET foreign_key_checks = 1`);
      }
    },
    async drop() {
      await admin.query(schemas.map((schema) => `DROP DATABASE \`${schema}\``).join(';'));
      await admin.end();
    },
  };
}
