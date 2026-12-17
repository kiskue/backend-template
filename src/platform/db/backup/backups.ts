import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline as connect, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import mysql, { type Connection } from 'mysql2';
import type { AppConfig } from '../../config/config.js';
import { connectionOptions, type LoginName } from '../data-source.js';
import { BackupError, decryptFile, encryptPieces } from './encrypted-file.js';
import { claimDatabase } from '../owner.js';
import { compareTables, dumpSql, loadSql, tablesIn } from './sql-dump.js';

export interface Backup {
  path: string;
  at: Date;
}

export interface Contents {
  file: string;
  megabytes: number;
  tables: number;
  rows: number;
}

const DAY_MS = 86_400_000;
/** Kept even when they are old, for example after the server was off for a month. */
const ALWAYS_KEEP = 3;

/** Encrypted copies of the database in a folder. `docs/runbooks/restore-backup.md` says how to use one. */
export class Backups {
  private readonly prefix: string;

  constructor(private readonly config: AppConfig) {
    this.prefix = `${config.app.name}-${config.app.env}-`;
  }

  /** Saves all tables as they are at this moment. The app can keep running. Null when there are no tables yet. */
  async create({ now = new Date(), signal }: { now?: Date; signal?: AbortSignal } = {}): Promise<Contents | null> {
    const { backup, db, secrets } = this.config;
    await mkdir(backup.folder, { recursive: true, mode: 0o700 });
    const stamp = now.toISOString().replace(/[-:]|\.\d+/g, '');
    const path = join(backup.folder, `${this.prefix}${stamp}.sql.gz.enc`);
    const unfinished = `${path}.part`;
    const found: Contents = { file: basename(path), megabytes: 0, tables: 0, rows: 0 };
    try {
      await this.connected('app', async (connection) => {
        const sql = dumpSql(connection, [db.name, db.auditName], ({ rows }) => {
          found.tables += 1;
          found.rows += rows;
        });
        await pipeline(
          Readable.from(withLineEnds(sql)),
          createGzip(),
          (source: AsyncIterable<Buffer>) => encryptPieces(source, secrets.encryption),
          createWriteStream(unfinished, { flags: 'wx', mode: 0o600, flush: true }),
          { ...(signal ? { signal } : {}) },
        );
      });
      if (found.tables === 0) return null;
      await rename(unfinished, path);
      return { ...found, megabytes: await megabytes(path) };
    } finally {
      await rm(unfinished, { force: true });
    }
  }

  /** The oldest first. */
  async list(): Promise<Backup[]> {
    const names = await readdir(this.config.backup.folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return names
      .filter((name) => name.startsWith(this.prefix) && name.endsWith('.sql.gz.enc'))
      .sort()
      .flatMap((name) => {
        const at = timeOf(name);
        return at ? [{ path: join(this.config.backup.folder, name), at }] : [];
      });
  }

  async removeOld(now = new Date()): Promise<number> {
    const { folder, keepDays } = this.config.backup;
    const oldest = now.getTime() - keepDays * DAY_MS;
    const old = (await this.list()).slice(0, -ALWAYS_KEEP).filter(({ at }) => at.getTime() < oldest);
    for (const { path } of old) await rm(path);
    // Left behind when the server stopped in the middle of a backup.
    const unfinished = (await readdir(folder)).filter((name) => name.startsWith(this.prefix) && name.endsWith('.part'));
    for (const path of unfinished.map((name) => join(folder, name))) {
      if ((await stat(path)).mtimeMs < now.getTime() - DAY_MS) await rm(path);
    }
    return old.length;
  }

  /** How large the database is, as MySQL estimates it, and the folder in which it keeps its files. */
  async databaseSize(): Promise<{ megabytes: number; folder: string }> {
    const { name, auditName } = this.config.db;
    return this.connected('app', async (connection) => {
      const [[found]] = (await connection.promise().query(
        `SELECT SUM(data_length + index_length) / 1048576 AS size, @@datadir AS folder
         FROM information_schema.tables WHERE table_schema IN (?, ?)`,
        [name, auditName],
      )) as unknown as [[{ size: string | null; folder: string }]];
      return { megabytes: Math.round(Number(found.size ?? 0)), folder: found.folder };
    });
  }

  /**
   * Loads a backup into a schema next to the real one and checks that every table is exactly as it was. Then
   * deletes it again, unless you want to `keep` it, for example to look up old data.
   */
  async test(path: string, { keep = false } = {}): Promise<Contents & { problems: string[] }> {
    const { restoreName } = this.config.db;
    // The audit tables have other names than all others, so both schemas fit into one.
    const schemas = [restoreName, restoreName];
    return this.connected('migrator', async (connection) => {
      const db = connection.promise();
      await db.query(`DROP DATABASE IF EXISTS \`${restoreName}\``);
      await db.query(`CREATE DATABASE \`${restoreName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
      try {
        return await this.load(connection, path, schemas);
      } finally {
        if (!keep) await db.query(`DROP DATABASE \`${restoreName}\``);
      }
    });
  }

  /** Puts a backup into the real schemas. They must be empty, so this never overwrites anything. */
  async restore(path: string): Promise<Contents & { problems: string[] }> {
    const { name, auditName } = this.config.db;
    return this.connected('migrator', async (connection) => {
      const db = {
        query: async (sql: string, values?: unknown[]) => (await connection.promise().query(sql, values))[0],
      };
      await claimDatabase(db, this.config);
      const tables = [...(await tablesIn(connection, name)), ...(await tablesIn(connection, auditName))].length;
      if (tables > 0) {
        throw new BackupError(`"${name}" and "${auditName}" must be empty first, but they have ${tables} tables`);
      }
      return this.load(connection, path, [name, auditName]);
    });
  }

  private async load(connection: Connection, path: string, schemas: string[]) {
    const checks = await loadSql(connection, this.read(path), schemas);
    return {
      file: basename(path),
      megabytes: await megabytes(path),
      tables: checks.length,
      rows: checks.reduce((sum, { rows }) => sum + rows, 0),
      problems: await compareTables(connection, checks, schemas),
    };
  }

  /** The SQL in a backup, line by line. */
  read(path: string): AsyncGenerator<string> {
    const text = createGunzip();
    // Reading `text` reports the errors of both.
    connect(Readable.from(decryptFile(path, this.config.secrets.encryption)), text, () => undefined);
    return lines(text);
  }

  private async connected<T>(login: LoginName, work: (connection: Connection) => Promise<T>): Promise<T> {
    const connection = mysql.createConnection(connectionOptions(this.config, login));
    // Every query reports its own error. Without this, a lost connection would stop the whole process.
    connection.on('error', () => undefined);
    try {
      return await work(connection);
    } finally {
      connection.destroy();
    }
  }
}

async function* withLineEnds(sql: AsyncIterable<string>): AsyncGenerator<string> {
  for await (const line of sql) yield `${line}\n`;
}

async function* lines(source: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let waiting: Buffer[] = [];
  for await (const data of source) {
    let start = 0;
    for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
      yield Buffer.concat([...waiting, data.subarray(start, end)]).toString('utf8');
      waiting = [];
      start = end + 1;
    }
    waiting.push(data.subarray(start));
  }
}

const megabytes = async (path: string) => Math.round(((await stat(path)).size / 1_048_576) * 10) / 10;

/** Reads the time from `shop-production-20261216T013000Z.sql.gz.enc`. */
function timeOf(file: string): Date | undefined {
  const parts = /-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.sql\.gz\.enc$/.exec(file);
  if (!parts) return undefined;
  const [year = 0, month = 1, day, hour, minute, second] = parts.slice(1).map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}
