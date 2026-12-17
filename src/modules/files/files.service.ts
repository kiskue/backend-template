import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { type DataSource, type EntityManager, In } from 'typeorm';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config/config.js';
import { getContext } from '../../platform/context.js';
import type { BaseEntity } from '../../platform/db/base-entity.js';
import { unknownIdColumns } from '../../platform/db/id-columns.js';
import { inTransaction, lockById, onCommit } from '../../platform/db/transaction.js';
import { invalidField, unavailable } from '../../platform/errors.js';
import type { FileChange, FileKeeper, ReceivedFile, StoredUpload, UploadRule } from '../../platform/http/upload.js';
import { defineJob } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Logger } from '../../platform/logging/logger.js';
import { type Extension, newFileName, type Storage } from '../../platform/storage/storage.js';
import { Turns } from '../../platform/turns.js';
import type { AuditService } from '../audit/audit.service.js';
import type { AlertService } from '../notifications/alert.service.js';
import { documentType, RefusedFile, toWebp } from './convert.js';
import { StoredFile } from './file.entity.js';
import type { VirusScanner } from './virus-scanner.js';

export const deleteFile = defineJob('files.delete', z.strictObject({ id: z.uuid(), name: z.string() }));

/** Anything younger may belong to a request that is still being handled. */
const LEFTOVER_AGE_MS = 24 * 60 * 60_000;
const BATCH = 500;
/** Converting an image uses a lot of memory and processor time, and logins need some of that too. */
const AT_ONCE = 2;

export interface FilesServiceParts {
  config: AppConfig;
  db: DataSource;
  storage: Storage;
  outbox: Outbox;
  audit: AuditService;
  alerts: AlertService;
  logger: Logger;
  scanner?: VirusScanner | undefined;
  tempFolder: string;
}

type Checked = Pick<StoredUpload, 'size' | 'width' | 'height'> & { path: string; extension: Extension };

/** The columns that can hold the ID of a file. */
type FileColumn<Owner> = {
  [Name in keyof Owner]-?: Owner[Name] extends string | null ? Name : never;
}[keyof Owner] &
  string;

export class FilesService implements FileKeeper {
  private readonly turns = new Turns(AT_ONCE);
  private readonly inUse = new WeakSet<StoredUpload>();

  constructor(private readonly parts: FilesServiceParts) {}

  /**
   * Gives a record its new file, or removes it. The old file is deleted as soon as the change is saved, and
   * stays when saving fails. Lock the record before this and save it after, so two edits at the same moment
   * take turns. `column` needs a `@ManyToOne` relation to `StoredFile`.
   */
  async set<Owner extends BaseEntity>(
    tx: EntityManager,
    record: Owner,
    column: FileColumn<Owner>,
    change: FileChange,
  ): Promise<void> {
    // The nightly cleanup follows the relations. Without one, it would delete the file.
    const { tableName, relations } = tx.connection.getMetadata(record.constructor);
    const linked = relations.some(({ type, joinColumns }) => {
      return type === StoredFile && joinColumns.some((join) => join.propertyName === column);
    });
    if (!linked) throw new Error(`${tableName}.${column} needs a @ManyToOne relation to StoredFile`);
    const values = record as Record<FileColumn<Owner>, string | null | undefined>;
    values[column] = await this.next(tx, values[column] ?? null, change);
  }

  private async next(tx: EntityManager, currentId: string | null, change: FileChange): Promise<string | null> {
    if (change === undefined) return currentId;
    const current = currentId === null ? null : await tx.findOneBy(StoredFile, { id: currentId });
    if (change && change.fingerprint === current?.fingerprint) return currentId;
    if (current) await this.parts.outbox.add(tx, deleteFile, { id: current.id, name: current.name });
    if (change === null) return null;
    const file = await tx.save(Object.assign(new StoredFile(), change));
    onCommit(tx, () => this.inUse.add(change));
    return file.id;
  }

  /**
   * Runs in the worker once no record uses the file any more. If one still does, MySQL refuses to delete the
   * row, and then the file stays too.
   */
  async delete({ id, name }: { id: string; name: string }): Promise<void> {
    await inTransaction(this.parts.db, async (tx) => {
      const file = await lockById(tx, StoredFile, id);
      if (file) await tx.remove(file);
    });
    await this.parts.storage.remove(name);
  }

  /** For answers. With the size, a page can keep the space free while the image loads. */
  async image(file: StoredFile | null | undefined) {
    if (!file) return null;
    const { id, name, width, height } = file;
    return { id, url: await this.parts.storage.link(name), width: width ?? 0, height: height ?? 0 };
  }

  /** For answers. The link downloads the file under the name that its sender gave it. */
  async document(file: StoredFile | null | undefined) {
    if (!file) return null;
    const { id, name, originalName, size } = file;
    return { id, url: await this.parts.storage.link(name, { downloadAs: originalName }), name: originalName, size };
  }

  async keep(field: string, file: ReceivedFile, { kind }: UploadRule, folder: string): Promise<StoredUpload> {
    const fingerprint = await hashOf(file.path);
    const check = () => (kind === 'image' ? this.checkImage(file, folder) : this.checkDocument(file, fingerprint));
    const { path, extension, ...details } = await this.turns.run(check).catch((error: unknown) => {
      throw error instanceof RefusedFile ? invalidField(field, error.message) : error;
    });
    const name = newFileName(extension);
    await this.parts.storage.save(name, path).catch((error: unknown) => {
      throw unavailable('The file could not be stored. Please try again', error);
    });
    return { name, originalName: cleanName(file.originalName, extension), fingerprint, ...details };
  }

  private async checkImage({ path }: ReceivedFile, folder: string): Promise<Checked> {
    const { data, width, height } = await toWebp(path);
    const converted = join(folder, newFileName('webp'));
    await writeFile(converted, data);
    return { path: converted, extension: 'webp', size: data.length, width, height };
  }

  private async checkDocument({ path }: ReceivedFile, fingerprint: string): Promise<Checked> {
    const extension = await documentType(path);
    const virus = await this.parts.scanner?.find(path);
    if (virus) {
      const details = { virus, fingerprint };
      await this.parts.audit.record({ action: 'upload.virus-found', entity: 'files', details });
      const { requestId, actor } = getContext();
      await this.parts.alerts.raise('upload.virus-found', 'Someone sent a file with a virus', {
        ...details,
        user: actor.id,
        requestId,
      });
      throw new RefusedFile('This file contains a virus');
    }
    return { path, extension, size: (await stat(path)).size, width: null, height: null };
  }

  async discardUnused(uploads: StoredUpload[]): Promise<void> {
    for (const upload of uploads) {
      if (this.inUse.has(upload)) continue;
      try {
        // When the connection breaks in the middle of saving, only the database knows if it was saved.
        const saved = await this.parts.db.getRepository(StoredFile).existsBy({ name: upload.name });
        if (!saved) await this.parts.storage.remove(upload.name);
      } catch (error) {
        this.parts.logger.warn({ err: error, file: upload.name }, 'Unused file left for the nightly cleanup');
      }
    }
  }

  /**
   * For a nightly job: removes what nothing points to, for example because the server stopped in the middle
   * of a request. It never touches anything from the last 24 hours. `maintenance` is a connection that can also
   * read the trash.
   */
  async removeLeftovers(
    maintenance: DataSource,
    now = new Date(),
  ): Promise<{ records: number; files: number; uploads: number }> {
    const before = new Date(now.getTime() - LEFTOVER_AGE_MS);
    const records = await this.unusedRecords(maintenance, before);
    for (const record of records) await this.delete(record);

    const { total, strays } = await this.strayFiles(before);
    // After restoring an old backup, the database doesn't know the newest files. Better ask a person then.
    if (strays.length > 20 && strays.length > total / 5) {
      throw new Error(
        `${strays.length} of ${total} files belong to no record, so nothing was deleted. Was an old database restored?`,
      );
    }
    for (const name of strays) await this.parts.storage.remove(name);
    return { records: records.length, files: strays.length, uploads: await this.removeOldUploads(before) };
  }

  /**
   * Looks in every table that has a relation to `files`, so a new one needs no change here. Columns that are no
   * longer in the code count too, also in the trash: their files must still be there when somebody goes back.
   */
  private async unusedRecords(db: DataSource, before: Date): Promise<StoredFile[]> {
    const query = db
      .createQueryBuilder(StoredFile, 'file')
      .select(['file.id', 'file.name'])
      .where('file.createdAt < :before', { before })
      .limit(BATCH);
    for (const { target, relations } of db.entityMetadatas) {
      for (const { propertyPath, type } of relations) {
        if (type !== StoredFile) continue;
        query.andWhere((outer) => {
          const owner = outer.subQuery().select('1').from(target, 'owner');
          return `NOT EXISTS ${owner.where(`owner.${propertyPath} = file.id`).getQuery()}`;
        });
      }
    }
    for (const { table, column } of await unknownIdColumns(db, this.parts.config.db)) {
      query.andWhere(`NOT EXISTS (SELECT 1 FROM ${table} AS unknown_owner WHERE unknown_owner.${column} = file.id)`);
    }
    return query.getMany();
  }

  /** Files in the storage that have no row in the database. */
  private async strayFiles(before: Date): Promise<{ total: number; strays: string[] }> {
    const strays: string[] = [];
    let total = 0;
    let batch: string[] = [];
    const check = async () => {
      if (batch.length === 0) return;
      const rows = await this.parts.db
        .getRepository(StoredFile)
        .find({ where: { name: In(batch) }, select: { name: true } });
      const known = new Set(rows.map((row) => row.name));
      strays.push(...batch.filter((name) => !known.has(name)));
      batch = [];
    };
    for await (const { name, savedAt } of this.parts.storage.list()) {
      total += 1;
      if (savedAt < before) batch.push(name);
      if (batch.length >= BATCH) await check();
    }
    await check();
    return { total, strays };
  }

  private async removeOldUploads(before: Date): Promise<number> {
    const { tempFolder } = this.parts;
    let removed = 0;
    for (const name of await readdir(tempFolder).catch(() => [])) {
      const path = join(tempFolder, name);
      if ((await stat(path)).mtime >= before) continue;
      await rm(path, { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }
}

async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/**
 * The name for downloads. It always ends in what the file really is, because a PDF called `invoice.hta`
 * runs as a program on Windows.
 */
function cleanName(typed: string, extension: Extension): string {
  const name = typed
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .replace(/^.*[/\\]/, '')
    .trim()
    .slice(0, 190)
    .toWellFormed();
  return name.toLowerCase().endsWith(`.${extension}`) ? name : `${name || 'file'}.${extension}`;
}
