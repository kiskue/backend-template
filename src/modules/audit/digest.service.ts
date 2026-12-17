import { Between, type DataSource, type EntityManager, IsNull, LessThan, MoreThan } from 'typeorm';
import { deriveKey, hmacHex, type Keyring, safeEqual, sha256Hex } from '../../platform/crypto.js';
import { inTransaction } from '../../platform/db/transaction.js';
import { AuditDigest } from './audit-digest.entity.js';
import { AuditLog } from './audit-log.entity.js';

const DAY_MS = 86_400_000;
const FIRST_LINK = 'start';

type Sealed = Pick<AuditDigest, 'fromSeq' | 'toSeq' | 'entries' | 'lastAt' | 'entriesHash' | 'keyId'>;

export interface VerifyReport {
  digests: number;
  entries: number;
  /** Digests whose entries were deleted because they were past their time. */
  expired: number;
  /** Entries written since the last digest. They are not protected yet. */
  waiting: number;
  oldestWaiting: Date | null;
  last: { digest: number; signature: string } | null;
  /** The first place where the history is not as it was written. */
  problem: string | null;
}

export interface DigestOptions {
  /** Entries per digest, and so also per deletion and per step of a check. */
  batch?: number;
  /** Entries younger than this may still be in the middle of being written. */
  settleMs?: number;
}

export class DigestService {
  private readonly batch: number;
  private readonly settleMs: number;

  constructor(
    private readonly db: DataSource,
    private readonly keys: Keyring,
    { batch = 2000, settleMs = 60_000 }: DigestOptions = {},
  ) {
    this.batch = batch;
    this.settleMs = settleMs;
  }

  /** Seals everything written since the last digest. Returns the new digests. */
  async seal(now = new Date()): Promise<AuditDigest[]> {
    const created: AuditDigest[] = [];
    for (;;) {
      const digest = await inTransaction(this.db, (tx) => this.sealNext(tx, now));
      if (!digest) return created;
      created.push(digest);
    }
  }

  private async sealNext(tx: EntityManager, now: Date): Promise<AuditDigest | null> {
    const previous = await tx.findOne(AuditDigest, { where: {}, order: { id: 'DESC' } });
    const fromSeq = (previous?.toSeq ?? 0) + 1;
    const settled = await tx.find(AuditLog, {
      select: { seq: true },
      where: { seq: MoreThan(fromSeq - 1), occurredAt: LessThan(new Date(now.getTime() - this.settleMs)) },
      order: { seq: 'ASC' },
      take: this.batch,
    });
    const toSeq = settled.at(-1)?.seq;
    if (toSeq === undefined) return null;
    // The lock waits for changes that are still running, so nothing can appear in this range later.
    const rows = await tx.find(AuditLog, {
      where: { seq: Between(fromSeq, toSeq) },
      order: { seq: 'ASC' },
      lock: { mode: 'pessimistic_read' },
    });
    const sealed: Sealed = {
      fromSeq,
      toSeq,
      entries: rows.length,
      lastAt: new Date(Math.max(...rows.map((row) => row.occurredAt.getTime()))),
      entriesHash: hashEntries(rows),
      keyId: this.keys.activeId,
    };
    const signature = this.sign(sealed, previous?.signature);
    return tx.save(Object.assign(new AuditDigest(), sealed, { signature, expiredAt: null, expirySignature: null }));
  }

  /** Checks the whole history and stops at the first problem. */
  async verify(): Promise<VerifyReport> {
    const report: VerifyReport = {
      digests: 0,
      entries: 0,
      expired: 0,
      waiting: 0,
      oldestWaiting: null,
      last: null,
      problem: null,
    };
    let previous: AuditDigest | undefined;
    for (;;) {
      const digests = await this.db.getRepository(AuditDigest).find({
        where: { id: MoreThan(previous?.id ?? 0) },
        order: { id: 'ASC' },
        take: 200,
      });
      for (const digest of digests) {
        const problem = await this.check(digest, previous);
        if (problem) return { ...report, problem: `Digest ${digest.id} (${rangeOf(digest)}): ${problem}` };
        report.digests += 1;
        if (digest.expiredAt) report.expired += 1;
        else report.entries += digest.entries;
        previous = digest;
      }
      if (digests.length === 0) break;
    }
    const unsealed = { seq: MoreThan(previous?.toSeq ?? 0) };
    const entries = this.db.getRepository(AuditLog);
    report.waiting = await entries.countBy(unsealed);
    report.oldestWaiting = (await entries.findOne({ where: unsealed, order: { seq: 'ASC' } }))?.occurredAt ?? null;
    report.last = previous ? { digest: previous.id, signature: previous.signature } : null;
    return report;
  }

  private async check(digest: AuditDigest, previous: AuditDigest | undefined): Promise<string | null> {
    if (digest.fromSeq !== (previous?.toSeq ?? 0) + 1) return 'a digest before this one is missing';
    if (!this.keys.keys.has(digest.keyId)) return `its key "${digest.keyId}" is not in DATA_ENCRYPTION_KEYS`;
    if (!safeEqual(this.sign(digest, previous?.signature), digest.signature)) return 'the digest itself was changed';
    const rows = await this.db.getRepository(AuditLog).find({
      where: { seq: Between(digest.fromSeq, digest.toSeq) },
      order: { seq: 'ASC' },
    });
    if (digest.expiredAt) {
      const proof = this.signExpiry(digest, digest.expiredAt);
      if (!safeEqual(proof, digest.expirySignature ?? '')) return 'its entries were not deleted by the retention job';
      return rows.length > 0 ? `${rows.length} entries exist that should be gone` : null;
    }
    const difference = rows.length - digest.entries;
    if (difference < 0) return `${-difference} of ${digest.entries} entries are missing`;
    if (difference > 0) return `${difference} entries were added later`;
    return safeEqual(hashEntries(rows), digest.entriesHash) ? null : 'an entry was changed';
  }

  /**
   * Deletes entries past their time, one digest at a time, so the rest can still be checked.
   * Needs the maintenance login: the app's own login can't delete from the history.
   */
  async removeExpired(
    maintenance: DataSource,
    retentionDays: number,
    now = new Date(),
  ): Promise<{ digests: number; entries: number }> {
    const due = await maintenance.getRepository(AuditDigest).find({
      where: { expiredAt: IsNull(), lastAt: LessThan(new Date(now.getTime() - retentionDays * DAY_MS)) },
      order: { id: 'ASC' },
    });
    let entries = 0;
    for (const digest of due) {
      await inTransaction(maintenance, async (tx) => {
        const { affected } = await tx.delete(AuditLog, { seq: Between(digest.fromSeq, digest.toSeq) });
        await tx.update(AuditDigest, digest.id, { expiredAt: now, expirySignature: this.signExpiry(digest, now) });
        entries += affected ?? 0;
      });
    }
    return { digests: due.length, entries };
  }

  private sign(digest: Sealed, previous: string | undefined): string {
    const { fromSeq, toSeq, entries, lastAt, entriesHash } = digest;
    const parts = [previous ?? FIRST_LINK, fromSeq, toSeq, entries, lastAt.toISOString(), entriesHash];
    return hmacHex(this.keyFor(digest.keyId), parts.join('|'));
  }

  private signExpiry({ keyId, signature }: AuditDigest, expiredAt: Date): string {
    return hmacHex(this.keyFor(keyId), ['expired', signature, expiredAt.toISOString()].join('|'));
  }

  private keyFor(id: string): Buffer {
    const key = this.keys.keys.get(id);
    if (!key) throw new Error(`Key "${id}" is missing`);
    return deriveKey(key, 'audit-digest');
  }
}

const rangeOf = ({ fromSeq, toSeq }: AuditDigest) => `entries ${fromSeq} to ${toSeq}`;

/** Empty columns are left out, so a column added in a later version doesn't change old digests. */
function hashEntries(rows: AuditLog[]): string {
  return sha256Hex(rows.map((row) => JSON.stringify(row, sortedWithoutEmpty)).join('\n'));
}

function sortedWithoutEmpty(_key: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const filled = Object.entries(value).filter(([, item]) => item !== null && item !== undefined);
  return Object.fromEntries(filled.sort(([a], [b]) => (a < b ? -1 : 1)));
}
