import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { DATE_TIME, HASH, NOW, wholeNumber } from '../../platform/db/columns.js';
import { AUDIT_SCHEMA } from '../../platform/db/data-source.js';
import { NotAudited } from '../../platform/db/policy.js';

/**
 * Seals a range of the history. Each digest is signed together with the one before it, so nobody can
 * change, add or remove an entry without breaking the chain. The key is not in the database.
 */
@Entity({ name: 'audit_digests', database: AUDIT_SCHEMA })
@NotAudited('It protects the audit trail')
export class AuditDigest {
  @PrimaryGeneratedColumn({ type: 'int', unsigned: true })
  id!: number;

  /** Always right after the previous digest. Unique, so two workers can't seal the same range. */
  @Column({ type: 'bigint', unsigned: true, unique: true, transformer: wholeNumber })
  fromSeq!: number;

  @Column({ type: 'bigint', unsigned: true, transformer: wholeNumber })
  toSeq!: number;

  @Column({ type: 'int', unsigned: true })
  entries!: number;

  /** When the last entry was written. Retention counts from here. */
  @Column(DATE_TIME)
  lastAt!: Date;

  @Column(HASH)
  entriesHash!: string;

  @Column(HASH)
  signature!: string;

  /** Which key from DATA_ENCRYPTION_KEYS signed it, so keys can be rotated. */
  @Column({ type: 'varchar', length: 20 })
  keyId!: string;

  @Column({ ...DATE_TIME, default: () => NOW })
  createdAt!: Date;

  /** When its entries were deleted because they were past their time. */
  @Column({ ...DATE_TIME, nullable: true })
  expiredAt!: Date | null;

  /** Proves that the retention job deleted them, and not somebody with access to the database. */
  @Column({ ...HASH, nullable: true })
  expirySignature!: string | null;
}
