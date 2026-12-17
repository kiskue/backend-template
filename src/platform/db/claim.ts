import { Column, type DataSource } from 'typeorm';
import { conflict, notFound } from '../errors.js';
import { BaseEntity } from './base-entity.js';
import { DATE_TIME } from './columns.js';
import { type EntityClass, Unlogged } from './policy.js';
import { inTransaction, lockById } from './transaction.js';

/** Longer than the calls to another system can take together. */
const CLAIM_MS = 60_000;
/** Something that keeps failing is tried for weeks, and the number has to fit in its column. */
const MOST_ATTEMPTS = 1000;

/** A record that one process at a time works on while it talks to another system. See `claimed`. */
export abstract class ClaimableEntity extends BaseEntity {
  @Unlogged()
  @Column({ ...DATE_TIME, nullable: true })
  claimedUntil: Date | null = null;

  /** How often it was claimed. Above 1, an earlier try may have reached the other system without an answer. */
  @Unlogged()
  @Column({ type: 'smallint', unsigned: true, default: 0 })
  attempts: number = 0;
}

/**
 * Runs `work` while no other process works on the same record. Use it around calls to another system,
 * where a transaction would hold its locks for too long. When a process dies, its claim ends by itself.
 */
export async function claimed<E extends ClaimableEntity, T>(
  db: DataSource,
  entity: EntityClass<E>,
  id: string,
  work: (record: E) => Promise<T>,
): Promise<T> {
  const until = new Date(Date.now() + CLAIM_MS);
  const record = await inTransaction(db, async (tx) => {
    const found = await lockById(tx, entity, id);
    if (!found) throw notFound();
    if (found.claimedUntil && found.claimedUntil > new Date()) return null;
    const attempts = Math.min(found.attempts + 1, MOST_ATTEMPTS);
    return tx.save(Object.assign(found, { claimedUntil: until, attempts }));
  });
  if (!record) {
    const headers = { 'Retry-After': '2' };
    throw conflict('IN_PROGRESS', 'This is being worked on right now. Try again in a moment', { headers });
  }
  try {
    return await work(record);
  } finally {
    await inTransaction(db, async (tx) => {
      const found = await lockById(tx, entity, id);
      const ours = found?.claimedUntil?.getTime() === until.getTime();
      if (found && ours) await tx.save(Object.assign(found, { claimedUntil: null }));
    }).catch(() => undefined);
  }
}
