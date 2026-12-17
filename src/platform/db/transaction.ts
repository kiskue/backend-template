import { setTimeout as wait } from 'node:timers/promises';
import type { DataSource, EntityManager, FindOptionsWhere } from 'typeorm';
import { dbErrorCode } from './data-source.js';
import type { EntityClass } from './policy.js';

interface Identified {
  id: string;
}

const MAX_ATTEMPTS = 3;
const callbacks = new WeakMap<EntityManager, (() => void)[]>();

/**
 * Runs `work` in one transaction. When MySQL cancels it because of a deadlock it runs again, so
 * `work` must only touch the database. Emails, files and payments go through the outbox.
 */
export async function inTransaction<T>(db: DataSource, work: (tx: EntityManager) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const afterCommit: (() => void)[] = [];
    try {
      const result = await db.transaction((tx) => {
        callbacks.set(tx, afterCommit);
        return work(tx);
      });
      for (const callback of afterCommit) callback();
      return result;
    } catch (error) {
      if (dbErrorCode(error) !== 'ER_LOCK_DEADLOCK' || attempt >= MAX_ATTEMPTS) throw error;
      await wait(10 + Math.random() * 40 * attempt);
    }
  }
}

/** Runs `callback` once the transaction is saved, and not at all if it is rolled back. */
export function onCommit(tx: EntityManager, callback: () => void): void {
  const list = callbacks.get(tx);
  if (!list) throw new Error('onCommit needs the manager given by inTransaction');
  list.push(callback);
}

/** Reads a record and holds it until the transaction ends, so nobody else can change it meanwhile. */
export function lockById<E extends Identified>(
  tx: EntityManager,
  entity: EntityClass<E>,
  id: string,
): Promise<E | null> {
  return tx.findOne(entity, { where: { id } as FindOptionsWhere<E>, lock: { mode: 'pessimistic_write' } });
}

/** Changes many records. Each one is read first, so each gets its own audit entry. */
export async function updateMany<E extends Identified>(
  tx: EntityManager,
  entity: EntityClass<E>,
  where: FindOptionsWhere<E>,
  changes: Partial<E>,
): Promise<number> {
  const rows = await tx.find(entity, { where, lock: { mode: 'pessimistic_write' } });
  await tx.save(
    rows.map((row) => Object.assign(row, changes)),
    { chunk: 200 },
  );
  return rows.length;
}

/** Deletes many records. Each one is read first, so each gets its own audit entry. */
export async function removeMany<E extends Identified>(
  tx: EntityManager,
  entity: EntityClass<E>,
  where: FindOptionsWhere<E>,
): Promise<number> {
  const rows = await tx.find(entity, { where, lock: { mode: 'pessimistic_write' } });
  await tx.remove(rows, { chunk: 200 });
  return rows.length;
}
