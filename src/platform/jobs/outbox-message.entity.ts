import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { DATE_TIME, encrypted, NOW, UUID } from '../db/columns.js';
import { NotAudited, Secret } from '../db/policy.js';

/** A job that failed for the last time is deleted after this long. Until then it can run again. */
export const KEEP_FAILED_DAYS = 90;

/**
 * A job that still has to be done. It is saved together with the change that causes it, and deleted
 * once it is done. Redis only gets its ID, so losing Redis loses no work.
 */
@Entity('outbox_messages')
@Index(['failedAt', 'queuedAt'])
@NotAudited('A to-do list for the worker. The change that caused the job is audited')
export class OutboxMessage {
  @PrimaryColumn(UUID)
  id!: string;

  @Column({ type: 'varchar', length: 60 })
  type!: string;

  /** Can contain login links, so it is encrypted. */
  @Secret()
  @Column({ type: 'mediumtext', transformer: encrypted('outbox_messages.payload') })
  payload!: string;

  @Column({ type: 'tinyint', unsigned: true })
  attempts!: number;

  /** The request that caused it, to follow one action through the logs and the audit trail. */
  @Column(UUID)
  requestId!: string;

  /** Not before this time. */
  @Column(DATE_TIME)
  runAt!: Date;

  @Column({ ...DATE_TIME, default: () => NOW })
  createdAt!: Date;

  /** When its ID was last given to Redis. */
  @Column({ ...DATE_TIME, nullable: true })
  queuedAt!: Date | null;

  /** Set after the last attempt. `npm run jobs -- --retry` starts it again. */
  @Column({ ...DATE_TIME, nullable: true })
  failedAt!: Date | null;

  @Column({ type: 'text', nullable: true })
  error!: string | null;
}
