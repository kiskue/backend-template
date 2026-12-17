import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../db/base-entity.js';
import { DATE_TIME, encrypted, HASH, UUID } from '../db/columns.js';
import { NotAudited, Secret } from '../db/policy.js';

/**
 * A request that must not happen twice. Its `id` is also the ID of the record that the request makes, so even
 * after a crash halfway there can be only one. Keys never expire.
 */
@Entity('idempotency_keys')
@Index(['userId', 'keyHash'], { unique: true })
@NotAudited('The payment, refund or order that the request made is in the audit trail')
export class IdempotencyKey extends BaseEntity {
  @Column(UUID)
  userId!: string;

  /** Of the key that the app chose. */
  @Secret()
  @Column(HASH)
  keyHash!: string;

  /** Of the request that came with it, so the key can't be used for another one. */
  @Secret()
  @Column(HASH)
  requestHash!: string;

  /** While the request is being handled. If the server dies, the app can try again after this moment. */
  @Column({ ...DATE_TIME, nullable: true })
  busyUntil!: Date | null;

  @Column({ type: 'smallint', unsigned: true, nullable: true })
  status!: number | null;

  /** The answer, as it was sent. */
  @Secret()
  @Column({ type: 'mediumtext', nullable: true, transformer: encrypted('idempotency_keys.answer') })
  answer!: string | null;
}
