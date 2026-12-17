import type { Redis } from 'ioredis';
import { type DataSource, type EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { claimed } from '../../platform/db/claim.js';
import { dbErrorCode } from '../../platform/db/data-source.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { notFound, unavailable } from '../../platform/errors.js';
import { defineJob, growingDelay, MINUTE, SECOND } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Logger } from '../../platform/logging/logger.js';
import { defineMessage } from '../../platform/realtime/define.js';
import type { Realtime } from '../../platform/realtime/realtime.js';
import type { Storage } from '../../platform/storage/storage.js';
import { StoredFile } from '../files/file.entity.js';
import type { AlertService } from '../notifications/alert.service.js';
import type { WebhookGuard } from '../notifications/webhook-guard.js';
import {
  type Conversion,
  type DocRenderClient,
  DocRenderError,
  FILE_PROBLEMS,
  type ReadyConversion,
} from './doc-render-client.js';
import { SlideDeck } from './slide-deck.entity.js';

/** `once`: something else already plans the next look. */
export const convertFile = defineJob(
  'slides.convert',
  z.strictObject({ id: z.uuid(), once: z.boolean().default(false) }),
);
/** Tells the person who sent the file that its slides are ready, or that they failed. */
export const slidesChanged = defineMessage('slides.changed', z.strictObject({ fileId: z.uuid() }));

/** One conversion can take 25 seconds, and emails use the same worker. */
const AT_ONCE = 3;
/** Looks at one file, which is about 100 minutes. */
const GIVE_UP_AFTER = 200;

export interface Slides {
  status: 'off' | 'waiting' | 'ready' | 'failed';
  slides: { index: number; url: string }[];
  pdfUrl: string | null;
  expiresAt: Date | null;
  problem: { code: string; message: string } | null;
}
const without = (status: Slides['status']): Slides => ({
  status,
  slides: [],
  pdfUrl: null,
  expiresAt: null,
  problem: null,
});

export interface SlidesParts {
  db: DataSource;
  redis: Redis;
  logger: Logger;
  outbox: Outbox;
  alerts: AlertService;
  realtime: Realtime;
  storage: Storage;
  webhooks: WebhookGuard;
  /** Missing when DOC_RENDER_BASE_URL is empty. */
  client: DocRenderClient | undefined;
}

/** Shows documents as slides, with the Doc Render API. The worker talks to it, so nobody has to wait. */
export class SlidesService {
  private running = 0;
  private readonly looking = new Map<string, Promise<Slides | null>>();

  constructor(private readonly parts: SlidesParts) {}

  /**
   * Call this in the transaction that gives a record its document. After a failure it starts again, so a
   * person can simply send the same file once more.
   */
  async prepare(tx: EntityManager, fileId: string, userId: string | null): Promise<void> {
    if (!this.parts.client) return;
    const existing = await tx.findOne(SlideDeck, { where: { fileId }, lock: { mode: 'pessimistic_write' } });
    if (existing && existing.status !== 'failed') return;
    await this.start(tx, Object.assign(existing ?? new SlideDeck(), { fileId, userId }));
  }

  private async start(tx: EntityManager, deck: SlideDeck): Promise<void> {
    Object.assign(deck, { status: 'waiting', conversionId: null, problem: null, errors: 0, attempts: 0 });
    await tx.save(deck);
    await this.parts.outbox.add(tx, convertFile, { id: deck.id, once: false });
  }

  /** The slides of a file, with links that work for at least an hour. */
  async of(fileId: string): Promise<Slides> {
    const { client, db } = this.parts;
    if (!client) return without('off');
    const deck = await db.getRepository(SlideDeck).findOneBy({ fileId });
    if (!deck) {
      // The file is older than these settings.
      await inTransaction(db, (tx) => this.prepare(tx, fileId, null)).catch(ignoreDuplicate);
      return without('waiting');
    }
    if (deck.status === 'failed') {
      const code = deck.problem ?? 'CONVERSION_FAILED';
      return { ...without('failed'), problem: { code, message: FILE_PROBLEMS[code] } };
    }
    if (deck.status === 'waiting' || deck.conversionId === null) return without('waiting');
    const links = await this.linksOf(client, deck.conversionId);
    if (links) return links;
    await this.startAgain(deck.id, deck.conversionId);
    return without('waiting');
  }

  /** Many people can open the same slides at once. All of them wait for one answer, because calls are limited. */
  private linksOf(client: DocRenderClient, conversionId: string): Promise<Slides | null> {
    let links = this.looking.get(conversionId);
    if (!links) {
      links = this.findLinks(client, conversionId).finally(() => this.looking.delete(conversionId));
      this.looking.set(conversionId, links);
    }
    return links;
  }

  private async findLinks(client: DocRenderClient, conversionId: string): Promise<Slides | null> {
    const saved = await this.parts.redis.get(`slides:${conversionId}`).catch(() => null);
    if (saved !== null) {
      const links = JSON.parse(saved) as Slides;
      return { ...links, expiresAt: links.expiresAt && new Date(links.expiresAt) };
    }
    const conversion = await client.find(conversionId).catch((error: unknown) => {
      throw unavailable('The slides can not be opened right now. Please try again', error);
    });
    return conversion.status === 'ready' ? this.remember(conversion) : null;
  }

  /** It was deleted after 24 hours without visitors. The first visitor after that starts it again. */
  private async startAgain(id: string, conversionId: string): Promise<void> {
    await inTransaction(this.parts.db, async (tx) => {
      const deck = await lockById(tx, SlideDeck, id);
      if (deck?.status === 'ready' && deck.conversionId === conversionId) await this.start(tx, deck);
    });
  }

  private async remember({ id, expiresIn, slides, pdf }: ReadyConversion): Promise<Slides> {
    const expiresAt = new Date(Date.now() + expiresIn * SECOND);
    const links: Slides = { ...without('ready'), slides, pdfUrl: pdf.url, expiresAt };
    // Shorter than the links work, so a visitor never gets one that is about to end: 5 of 6 hours.
    const seconds = Math.max(1, Math.floor((expiresIn * 5) / 6));
    await this.parts.redis.set(`slides:${id}`, JSON.stringify(links), 'EX', seconds).catch(() => undefined);
    return links;
  }

  /** Runs in the worker: sends a file, and looks again until Doc Render is done with it. */
  async convert({ id, once }: { id: string; once: boolean }): Promise<void> {
    const { client, db } = this.parts;
    const decks = db.getRepository(SlideDeck);
    // Switched off meanwhile. When it is on again, the first visitor starts it again.
    if (!client) return void (await decks.delete({ id, status: 'waiting' }));
    if (!(await decks.existsBy({ id, status: 'waiting' }))) return;
    if (this.running >= AT_ONCE) {
      if (once) return;
      // Many documents come back one after another, about one a second. Doc Render allows no more than that.
      const waiting = await decks.countBy({ status: 'waiting' });
      return this.lookAgain(id, {}, Math.min(Math.max(waiting, 5), 600) * SECOND);
    }
    this.running += 1;
    try {
      await claimed(db, SlideDeck, id, (deck) => this.step(client, deck, once));
    } finally {
      this.running -= 1;
    }
  }

  private async step(client: DocRenderClient, deck: SlideDeck, once: boolean): Promise<void> {
    const { db, storage } = this.parts;
    const { id, fileId, conversionId, attempts } = deck;
    if (deck.status !== 'waiting') return;
    const file = await db.getRepository(StoredFile).findOneBy({ id: fileId });
    if (!file) return void (await db.getRepository(SlideDeck).delete({ id }));
    let answer: Conversion;
    try {
      answer = conversionId ? await client.find(conversionId) : await client.convert(await storage.link(file.name));
    } catch (error) {
      return once ? undefined : this.tryLater(deck, error);
    }
    if (answer.status === 'failed') return this.finish(id, answer);
    if (answer.status === 'ready') {
      await this.remember(answer);
      return this.finish(id, { status: 'ready', conversionId: answer.id });
    }
    if (once) return;
    if (answer.status === 'lost') {
      return this.tryLater({ ...deck, conversionId: null }, new DocRenderError(answer.code));
    }
    if (attempts > GIVE_UP_AFTER) return this.finish(id, { status: 'failed', problem: 'CONVERSION_TIMEOUT' });
    await this.lookAgain(id, { conversionId: answer.id }, Math.min(3 * attempts, 30) * SECOND);
  }

  /** The problem is not the file, so the file waits until Doc Render can help again. */
  private async tryLater(
    deck: Pick<SlideDeck, 'id' | 'fileId' | 'conversionId' | 'attempts' | 'errors'>,
    error: unknown,
  ): Promise<void> {
    const { logger, alerts } = this.parts;
    const { id, fileId, conversionId } = deck;
    // This look told us nothing, so it doesn't count.
    const changes = { conversionId, attempts: deck.attempts - 1 };
    if (error instanceof DocRenderError && error.retryAfterMs) return this.lookAgain(id, changes, error.retryAfterMs);

    const errors = deck.errors + 1;
    logger.warn({ err: error, file: fileId, errors }, 'Doc Render could not help, it will be asked again');
    await this.lookAgain(id, { ...changes, errors }, Math.min(growingDelay(errors), 60 * MINUTE));
    // Not for a short restart. Everything goes on by itself once it works again.
    if (errors === 3) {
      await alerts.raise('slides.unavailable', 'Documents can not be turned into slides', {
        reason: error instanceof Error ? error.message : String(error),
        next: 'See "When it does not work" in docs/slides.md',
      });
    }
  }

  private async lookAgain(id: string, changes: Partial<SlideDeck>, delayMs: number): Promise<void> {
    const { db, outbox } = this.parts;
    await inTransaction(db, async (tx) => {
      const deck = await lockById(tx, SlideDeck, id);
      if (deck?.status !== 'waiting') return;
      await tx.save(Object.assign(deck, changes));
      await outbox.add(tx, convertFile, { id, once: false }, { delayMs });
    });
  }

  private async finish(id: string, changes: Partial<SlideDeck>): Promise<void> {
    const { db, realtime } = this.parts;
    await inTransaction(db, async (tx) => {
      const deck = await lockById(tx, SlideDeck, id);
      if (deck?.status !== 'waiting') return;
      await tx.save(Object.assign(deck, changes));
      if (deck.userId) realtime.send(tx, [deck.userId], slidesChanged, { fileId: deck.fileId });
    });
  }

  /** A webhook is only a hint to look now instead of later. So an old one that is sent again does no harm. */
  async receive(body: Buffer, signature: string | undefined): Promise<void> {
    const { client, db, outbox, webhooks } = this.parts;
    if (!client) throw notFound('Webhook');
    let conversionId: string;
    try {
      conversionId = client.readWebhook(body, signature);
    } catch (error) {
      return webhooks.refuse('doc-render', error);
    }
    const deck = await db.getRepository(SlideDeck).findOneBy({ conversionId, status: 'waiting' });
    if (deck) await inTransaction(db, (tx) => outbox.add(tx, convertFile, { id: deck.id, once: true }));
  }

  /** For a nightly job: forgets the slides of files that were deleted. */
  async removeOld(): Promise<number> {
    const decks = await this.parts.db
      .createQueryBuilder(SlideDeck, 'deck')
      .leftJoin(StoredFile, 'file', 'file.id = deck.fileId')
      .where('file.id IS NULL')
      .limit(1000)
      .getMany();
    if (decks.length > 0) {
      await this.parts.db.getRepository(SlideDeck).delete({ id: In(decks.map(({ id }) => id)) });
    }
    return decks.length;
  }
}

/** Two visitors at the same moment. One of them is enough. */
function ignoreDuplicate(error: unknown): void {
  if (dbErrorCode(error) !== 'ER_DUP_ENTRY') throw error;
}
