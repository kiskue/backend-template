import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AuditDigest } from '../../../src/modules/audit/audit-digest.entity.js';
import { AuditLog } from '../../../src/modules/audit/audit-log.entity.js';
import { AuditService } from '../../../src/modules/audit/audit.service.js';
import { DigestService } from '../../../src/modules/audit/digest.service.js';
import { openDataSource } from '../../../src/platform/db/data-source.js';
import { type AppDatabase, createAppDatabase } from '../../support/app-database.js';

const DAY_MS = 86_400_000;
const entities = [AuditLog, AuditDigest];

let app: AppDatabase;
let digests: DigestService;
/** Somebody with full access to the database, but without the keys of the app. */
let intruder: Awaited<ReturnType<typeof openDataSource>>;

beforeAll(async () => {
  app = await createAppDatabase();
  intruder = await openDataSource(app.config, 'migrator', { entities });
  digests = new DigestService(app.db, app.config.secrets.encryption, { batch: 3, settleMs: -5000 });
});
afterAll(async () => {
  await intruder.destroy();
  await app.drop();
});
afterEach(async () => {
  await intruder.getRepository(AuditDigest).clear();
  await intruder.getRepository(AuditLog).clear();
});

const write = async (count: number) => {
  const audit = new AuditService(app.db);
  for (let i = 1; i <= count; i += 1)
    await audit.record({ action: 'login.failed', details: { attempt: i, nested: { b: 1, a: 2 } } });
};
const problem = async () => (await digests.verify()).problem;

describe('audit digest [ISO 5.33]', () => {
  it('seals every entry once, in ranges that follow each other', async () => {
    await write(7);
    expect((await digests.seal()).map(({ fromSeq, toSeq, entries }) => [fromSeq, toSeq, entries])).toEqual([
      [1, 3, 3],
      [4, 6, 3],
      [7, 7, 1],
    ]);
    expect(await digests.seal()).toEqual([]);
    await write(1);
    expect(await digests.verify()).toMatchObject({ digests: 3, entries: 7, expired: 0, waiting: 1, problem: null });
  });

  it.each([
    [
      'a changed entry',
      () => intruder.getRepository(AuditLog).update(5, { actorId: 'somebody-else' }),
      'Digest 2 (entries 4 to 6): an entry was changed',
    ],
    [
      'a removed entry',
      () => intruder.getRepository(AuditLog).delete(5),
      'Digest 2 (entries 4 to 6): 1 of 3 entries are missing',
    ],
    [
      'a removed digest',
      () => intruder.getRepository(AuditDigest).delete(2),
      'Digest 3 (entries 7 to 7): a digest before this one is missing',
    ],
    [
      'a digest made to fit',
      () => intruder.getRepository(AuditDigest).update(2, { entries: 2 }),
      'Digest 2 (entries 4 to 6): the digest itself was changed',
    ],
    [
      'entries deleted as if they had expired',
      async () => {
        await intruder.getRepository(AuditLog).delete([4, 5, 6]);
        await intruder.getRepository(AuditDigest).update(2, { expiredAt: new Date(), expirySignature: 'a'.repeat(64) });
      },
      'Digest 2 (entries 4 to 6): its entries were not deleted by the retention job',
    ],
  ])('finds %s', async (_name, change, expected) => {
    await write(7);
    await digests.seal();
    expect(await problem()).toBeNull();
    await change();
    expect(await problem()).toBe(expected);
  });

  it('finds an entry slipped into a gap', async () => {
    await write(1);
    // A rolled-back change uses up a number and leaves a gap.
    await app.db
      .transaction(async (tx) => {
        await new AuditService(app.db).record({ action: 'logout' }, tx);
        throw new Error('undo');
      })
      .catch(() => undefined);
    await write(1);
    await digests.seal();
    expect(await digests.verify()).toMatchObject({ entries: 2, problem: null });
    const [first] = await app.history();
    await intruder.getRepository(AuditLog).insert({ ...first, seq: 2 } as object);
    expect(await problem()).toBe('Digest 1 (entries 1 to 3): 1 entries were added later');
  });

  it('waits for a change that is still running, so it is not missed', async () => {
    await write(1);
    let finish = () => {};
    const audit = new AuditService(app.db);
    const slow = app.db.transaction(async (tx) => {
      await audit.record({ action: 'logout' }, tx);
      await new Promise<void>((resolve) => (finish = resolve));
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await write(1);
    const sealing = digests.seal();
    setTimeout(() => finish(), 300);
    await slow;
    expect((await sealing)[0]).toMatchObject({ fromSeq: 1, toSeq: 3, entries: 3 });
    expect(await problem()).toBeNull();
  });

  it('does not seal the same range twice when two workers run at once', async () => {
    await write(6);
    const both = await Promise.allSettled([digests.seal(), digests.seal()]);
    expect(both.some((result) => result.status === 'fulfilled')).toBe(true);
    await digests.seal();
    expect(await digests.verify()).toMatchObject({ digests: 2, entries: 6, problem: null });
  });
});

describe('retention [ISO 8.10]', () => {
  it('deletes only entries past their time, and the rest can still be checked', async () => {
    await write(3);
    await digests.seal();
    await write(2);
    await digests.seal();
    await intruder.destroy();
    const maintenance = await openDataSource(app.config, 'maintenance', { entities });
    try {
      expect(await digests.removeExpired(maintenance, 365)).toEqual({ digests: 0, entries: 0 });
      const [first] = await app.db.getRepository(AuditDigest).find({ order: { id: 'ASC' } });
      const justAfterFirst = new Date((first?.lastAt.getTime() ?? 0) + 365 * DAY_MS + 1);
      expect(await digests.removeExpired(maintenance, 365, justAfterFirst)).toEqual({ digests: 1, entries: 3 });
      expect((await app.history()).map((row) => row.seq)).toEqual([4, 5]);
      expect(await digests.verify()).toMatchObject({ digests: 2, entries: 2, expired: 1, problem: null });
    } finally {
      await maintenance.destroy();
      intruder = await openDataSource(app.config, 'migrator', { entities });
    }
  });
});
