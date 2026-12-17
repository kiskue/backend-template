import type { DataSource } from 'typeorm';
import { sha256Hex } from '../crypto.js';
import { dbErrorCode } from '../db/data-source.js';
import { inTransaction } from '../db/transaction.js';
import { AppError, badRequest, conflict } from '../errors.js';
import { IdempotencyKey } from './idempotency-key.entity.js';

/** Longer than any request takes. nginx gives up after the same time. */
const BUSY_MS = 120_000;

export interface Answer {
  status: number;
  body: object;
}

export interface OneTimeRequest {
  userId: string;
  /** The `Idempotency-Key` header. */
  key: string | undefined;
  /** Everything that makes this request different from another one. */
  content: unknown;
}

/**
 * Makes sure that a request has its effect once, however often an app sends it. The first answer is saved
 * and given again. A request that failed can be sent again with the same key, and then really runs again.
 * After a clear "no" it may even be a corrected one.
 */
export class Idempotency {
  constructor(private readonly db: DataSource) {}

  async once(request: OneTimeRequest, work: (newId: string) => Promise<Answer>): Promise<Answer & { again: boolean }> {
    const { id, busyUntil, saved, isFirst } = await this.begin(request);
    if (saved) return { ...saved, again: true };
    try {
      const answer = await work(id);
      await this.end(id, busyUntil, { status: answer.status, answer: JSON.stringify(answer.body) });
      return { ...answer, again: false };
    } catch (error) {
      // Refused at the first try means that nothing has happened, so the key is as good as new.
      const isUnused = isFirst && error instanceof AppError && error.status < 500;
      const keys = this.db.getRepository(IdempotencyKey);
      await (isUnused ? keys.delete({ id, busyUntil }) : this.end(id, busyUntil, {})).catch(() => undefined);
      throw error;
    }
  }

  private async begin({ userId, key, content }: OneTimeRequest) {
    const now = new Date();
    const busyUntil = new Date(now.getTime() + BUSY_MS);
    const mine = Object.assign(new IdempotencyKey(), {
      userId,
      keyHash: sha256Hex(readKey(key)),
      requestHash: sha256Hex(JSON.stringify(content, inFixedOrder)),
      busyUntil,
      status: null,
      answer: null,
    });
    try {
      await this.db.getRepository(IdempotencyKey).insert(mine);
      return { id: mine.id, busyUntil, saved: null, isFirst: true };
    } catch (error) {
      if (dbErrorCode(error) !== 'ER_DUP_ENTRY') throw error;
    }
    return inTransaction(this.db, async (tx) => {
      const { keyHash, requestHash } = mine;
      const first = await tx.findOneOrFail(IdempotencyKey, {
        where: { userId, keyHash },
        lock: { mode: 'pessimistic_write' },
      });
      if (first.requestHash !== requestHash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for another request');
      }
      if (first.status !== null && first.answer !== null) {
        const saved = { status: first.status, body: JSON.parse(first.answer) as object };
        return { id: first.id, busyUntil, saved, isFirst: false };
      }
      if (first.busyUntil && first.busyUntil > now) {
        throw conflict('REQUEST_IN_PROGRESS', 'The first request with this key is still being handled', {
          headers: { 'Retry-After': '2' },
        });
      }
      await tx.update(IdempotencyKey, first.id, { busyUntil });
      return { id: first.id, busyUntil, saved: null, isFirst: false };
    });
  }

  /** Does nothing when this request took so long that another one has taken over. */
  private async end(id: string, busyUntil: Date, result: { status?: number; answer?: string }): Promise<void> {
    await this.db.getRepository(IdempotencyKey).update({ id, busyUntil }, { busyUntil: null, ...result });
  }
}

/** The standard puts the key in quotes, but most apps and payment providers don't. Both are fine. */
function readKey(header: string | undefined): string {
  const key = /^("?)([\x21\x23-\x7e]{16,100})\1$/.exec(header?.trim() ?? '')?.[2];
  if (key !== undefined) return key;
  throw badRequest(
    'IDEMPOTENCY_KEY_MISSING',
    'Send an Idempotency-Key header: a new random value of 16 to 100 characters for each new request, and the same value when you send that request again',
  );
}

/** Apps may send the same fields in another order. */
const inFixedOrder = (_key: string, value: unknown): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;
