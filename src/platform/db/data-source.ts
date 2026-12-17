import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import mysql, { type PoolOptions } from 'mysql2';
import { DataSource, type EntitySubscriberInterface, getMetadataArgsStorage } from 'typeorm';
import type { AppConfig } from '../config/config.js';
import type { EntityClass } from './policy.js';
import { SchemaError } from './schema/error.js';

/**
 * `app` is what the running API and worker use. It can't create, change or delete tables.
 * `migrator` is only for db:sync and db:migrate, `maintenance` only for removing expired data.
 */
export type LoginName = 'app' | 'migrator' | 'maintenance';

export interface DataSourceParts {
  entities: EntityClass[];
  subscribers?: EntitySubscriberInterface[];
}

/** Use as `database` in `@Entity` for tables that live in the separate audit schema. */
export const AUDIT_SCHEMA = '(audit)';
const auditTables = new Set<object>();

const SQL_MODE = [
  'ONLY_FULL_GROUP_BY',
  'STRICT_TRANS_TABLES',
  'STRICT_ALL_TABLES',
  'NO_ZERO_IN_DATE',
  'NO_ZERO_DATE',
  'ERROR_FOR_DIVISION_BY_ZERO',
  'NO_ENGINE_SUBSTITUTION',
].join(',');

// Same rules on every server, whatever its defaults are: UTC, no silent truncation, and
// reads that see the latest saved data, which the "insert, else read the existing row" steps rely on.
const SESSION = `SET SESSION time_zone = '+00:00', sql_mode = '${SQL_MODE}', transaction_isolation = 'READ-COMMITTED'`;

export function connectionOptions(config: AppConfig, login: LoginName): PoolOptions {
  const credentials = config.db.logins[login];
  if (!credentials) {
    throw new Error(`Set DB_${login.toUpperCase()}_PASSWORD to use the "${login}" database login`);
  }
  return {
    host: config.db.host,
    port: config.db.port,
    user: credentials.user,
    password: credentials.password,
    charset: 'utf8mb4_0900_ai_ci',
    timezone: 'Z',
    connectTimeout: 10_000,
    ...(config.db.tls
      ? // Without verifyIdentity, every server with any valid certificate would do.
        {
          ssl: {
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
            verifyIdentity: true,
            ...readCa(config.db.tlsCaFile),
          },
        }
      : // Without TLS the server's key can't be trusted over a network, only on this machine.
        { allowPublicKeyRetrieval: config.db.sameMachine }),
  };
}

const readCa = (file: string | undefined) => (file ? { ca: readFileSync(file, 'utf8') } : {});

/** Connects with one of the three logins. Call `destroy()` when done. */
export async function openDataSource(
  config: AppConfig,
  login: LoginName,
  { entities, subscribers = [] }: DataSourceParts,
): Promise<DataSource> {
  const connection = connectionOptions(config, login);
  const connectionLimit = login === 'app' ? config.db.poolSize : 2;
  const pool: PoolOptions = {
    connectionLimit,
    maxIdle: Math.ceil(connectionLimit / 2),
    idleTimeout: 60_000,
    enableKeepAlive: true,
    queueLimit: 1000,
  };
  const dataSource = new DataSource({
    type: 'mysql',
    database: config.db.name,
    // Numbers stay numbers unless they are too large to be exact.
    supportBigNumbers: true,
    bigNumberStrings: false,
    // TypeORM drops options it doesn't know, so the pool is created here.
    driver: { ...mysql, createPool: (options: PoolOptions) => createPool({ ...options, ...connection, ...pool }) },
    entities,
    synchronize: false,
    migrationsRun: false,
    logging: false,
  });
  placeAuditTables(config.db.auditName);
  await dataSource.initialize().catch((error: unknown) => {
    const advice = config.deployed
      ? 'On a new server, first create the database with first-time.sh, see docs/deploy.md. Otherwise check the DB_ settings'
      : 'Is Docker Desktop running? Otherwise run: npm run setup';
    throw noConnection(config, error, advice);
  });
  // Only after initialize(), which replaces this list.
  dataSource.subscribers.push(...subscribers);
  return dataSource;
}

/** Says in plain words that MySQL can't be reached or refused a login. Other errors stay as they are. */
export function noConnection({ db }: AppConfig, error: unknown, advice: string): unknown {
  const code = dbErrorCode(error);
  if (code === undefined) return error;
  // Node gives no message when it tried several addresses.
  const reason = (error as Error).message || code;
  return new SchemaError(`MySQL on ${db.host}:${db.port} can't be used: ${reason}\n${advice}`, { cause: error });
}

function createPool(options: PoolOptions) {
  const pool = mysql.createPool(options);
  pool.on('connection', (connection) => connection.query(SESSION));
  return pool;
}

/** The audit schema's name comes from the settings, which aren't known yet when the classes load. */
function placeAuditTables(schema: string): void {
  for (const table of getMetadataArgsStorage().tables) {
    if (table.database === AUDIT_SCHEMA) auditTables.add(table);
    if (auditTables.has(table)) table.database = schema;
  }
}

/** The MySQL error name, such as `ER_DUP_ENTRY`, when there is one. */
export function dbErrorCode(error: unknown): string | undefined {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

/** Resolves when the database answers. */
export const ping = (db: DataSource): Promise<unknown> => db.query('SELECT 1');

/** How many milliseconds the clock of MySQL is ahead of ours or behind it. The way there and back doesn't count. */
export async function clockDifference(db: DataSource): Promise<number> {
  const asked = Date.now();
  const [{ now }] = await db.query<[{ now: number }]>('SELECT CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED) AS now');
  return Math.max(asked - now, now - Date.now(), 0);
}
