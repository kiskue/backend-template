import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { DATE_TIME, NOW, UUID, wholeNumber } from '../../platform/db/columns.js';
import { AUDIT_SCHEMA } from '../../platform/db/data-source.js';
import { NotAudited } from '../../platform/db/policy.js';

export interface ValueChange {
  old?: unknown;
  new?: unknown;
}

/**
 * One line in the history. It lives in a separate schema where the app can add and read, but not
 * change or delete.
 */
@Entity({ name: 'audit_logs', database: AUDIT_SCHEMA })
@Index(['entity', 'entityId', 'seq'])
@Index(['actorId', 'seq'])
@Index(['action', 'seq'])
@Index(['occurredAt'])
@NotAudited('It is the audit trail itself')
export class AuditLog {
  @PrimaryColumn({ type: 'bigint', unsigned: true, generated: 'increment', transformer: wholeNumber })
  seq!: number;

  /** The database's clock, so all servers agree. */
  @Column({ ...DATE_TIME, default: () => NOW })
  occurredAt!: Date;

  /** user, job, webhook, system or anonymous. */
  @Column({ type: 'varchar', length: 10 })
  actorType!: string;

  /** The user's ID, or the name of the job or payment provider. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  actorId!: string | null;

  /** `create`, `update` and `delete` for records, or an event such as `login.failed`. */
  @Column({ type: 'varchar', length: 60 })
  action!: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  entity!: string | null;

  /** Tables that link two records have two IDs here, separated by ":". */
  @Column({ type: 'varchar', length: 100, nullable: true })
  entityId!: string | null;

  /** Old and new values per field. Secrets are hidden and personal data is masked. */
  @Column({ type: 'json', nullable: true })
  changes!: Record<string, ValueChange> | null;

  @Column({ type: 'json', nullable: true })
  details!: Record<string, unknown> | null;

  @Column({ type: 'varchar', length: 45, nullable: true })
  ip!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  userAgent!: string | null;

  @Column(UUID)
  requestId!: string;

  @Column({ type: 'varchar', length: 5, nullable: true })
  apiVersion!: string | null;

  @Column({ ...UUID, nullable: true })
  sessionId!: string | null;
}
