import { type DataSource, type EntityManager, LessThan } from 'typeorm';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { notFound } from '../../platform/errors.js';
import type { FileChange, StoredUpload } from '../../platform/http/upload.js';
import type { FilesService } from '../files/files.service.js';
import type { Slides, SlidesService } from '../slides/slides.service.js';
import type { PersonalRecords } from '../users/personal-data.js';
import { Document } from './document.entity.js';

export class DocumentsService {
  readonly personal: PersonalRecords = {
    tables: [Document],
    read: async (userId) => {
      const documents = await this.db.getRepository(Document).find({ where: { userId }, relations: { file: true } });
      return Promise.all(
        documents.map(async ({ title, createdAt, file }) => ({
          title,
          createdAt,
          file: await this.files.document(file),
        })),
      );
    },
    erase: async (tx, userId) => {
      for (const document of await tx.find(Document, { where: { userId }, lock: { mode: 'pessimistic_write' } })) {
        await this.delete(tx, document);
      }
    },
  };

  constructor(
    private readonly db: DataSource,
    private readonly files: FilesService,
    private readonly slides: SlidesService,
  ) {}

  /** A person only sees their own. Newest first. Returns one more than `limit` when there are more. */
  list(userId: string, { before, limit }: { before?: string | undefined; limit: number }): Promise<Document[]> {
    return this.db.getRepository(Document).find({
      where: { userId, ...(before === undefined ? {} : { id: LessThan(before) }) },
      relations: { file: true },
      order: { id: 'DESC' },
      take: limit + 1,
    });
  }

  async get(userId: string, id: string): Promise<Document> {
    const document = await this.db
      .getRepository(Document)
      .findOne({ where: { id, userId }, relations: { file: true } });
    if (!document) throw notFound('Document');
    return document;
  }

  async slidesOf(userId: string, id: string): Promise<Slides> {
    return this.slides.of((await this.get(userId, id)).fileId);
  }

  create(userId: string, title: string, file: StoredUpload): Promise<string> {
    return inTransaction(this.db, async (tx) => {
      const document = Object.assign(new Document(), { userId, title });
      await this.save(tx, document, file);
      return document.id;
    });
  }

  async update(userId: string, id: string, changes: { title?: string }, file: StoredUpload | undefined): Promise<void> {
    await inTransaction(this.db, async (tx) => {
      const document = await lockDocument(tx, userId, id);
      await this.save(tx, Object.assign(document, changes), file);
    });
  }

  async remove(userId: string, id: string): Promise<void> {
    await inTransaction(this.db, async (tx) => {
      await this.delete(tx, await lockDocument(tx, userId, id));
    });
  }

  private async delete(tx: EntityManager, document: Document): Promise<void> {
    await this.files.set(tx, document, 'fileId', null);
    await tx.remove(document);
  }

  private async save(tx: EntityManager, document: Document, file: FileChange): Promise<void> {
    await this.files.set(tx, document, 'fileId', file);
    await tx.save(document);
    if (file) await this.slides.prepare(tx, document.fileId, document.userId);
  }
}

async function lockDocument(tx: EntityManager, userId: string, id: string): Promise<Document> {
  const document = await lockById(tx, Document, id);
  if (document?.userId !== userId) throw notFound('Document');
  return document;
}
