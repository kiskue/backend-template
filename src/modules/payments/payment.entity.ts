import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { ClaimableEntity } from '../../platform/db/claim.js';
import { DATE_TIME, EXTERNAL_ID, UUID, wholeNumber } from '../../platform/db/columns.js';
import { NotAudited, Unlogged } from '../../platform/db/policy.js';
import { User } from '../users/user.entity.js';

const MONEY = { type: 'bigint', unsigned: true, transformer: wholeNumber } as const;

/** Why money arrived that doesn't pay for anything. Someone has to look at it, and usually refund it. */
export type PaymentProblem =
  | 'already-paid'
  | 'not-payable'
  | 'wrong-amount'
  | 'wrong-currency'
  /** A test payment on production, or a real one anywhere else. */
  | 'wrong-mode';

/** One try to pay for something. */
@Entity('payments')
// The database itself makes sure that there is only one open payment for the same thing.
@Index(['payableType', 'payableId', 'openSlot'], { unique: true })
@Index(['openSlot', 'expiresAt'])
@Index(['problem'])
export class Payment extends ClaimableEntity {
  /** What it pays for, such as `order`, and the ID of that record. */
  @Column({ type: 'varchar', length: 40 })
  payableType!: string;

  @Column(UUID)
  payableId!: string;

  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'varchar', length: 40 })
  provider!: string;

  @Column(MONEY)
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  /** `starting`: saved, but the provider has not answered yet. */
  @Column({ type: 'varchar', length: 10 })
  status!: 'starting' | 'open' | 'paid' | 'closed';

  /** 1 while it can be paid, and empty after that. MySQL allows any number of empty ones in a unique index. */
  @Unlogged()
  @Column({ type: 'tinyint', unsigned: true, nullable: true })
  openSlot!: 1 | null;

  @Column(DATE_TIME)
  expiresAt!: Date;

  /** The provider's own ID. */
  @Column({ ...EXTERNAL_ID, nullable: true })
  checkoutId!: string | null;

  @Unlogged()
  @Column({ type: 'varchar', length: 2048, nullable: true })
  checkoutUrl!: string | null;

  @Column({ ...DATE_TIME, nullable: true })
  paidAt!: Date | null;

  /** What really arrived. */
  @Column({ ...MONEY, nullable: true })
  paidAmount!: number | null;

  @Column({ type: 'char', length: 3, nullable: true })
  paidCurrency!: string | null;

  @Column({ ...MONEY, default: 0 })
  refundedAmount!: number;

  @Column({ type: 'varchar', length: 20, nullable: true })
  problem!: PaymentProblem | null;

  /** How somebody solved the problem outside this system. */
  @Column({ type: 'varchar', length: 200, nullable: true })
  resolution!: string | null;
}

@Entity('refunds')
@Index(['status'])
export class Refund extends ClaimableEntity {
  @Column(UUID)
  paymentId!: string;

  @ManyToOne(() => Payment)
  @JoinColumn({ name: 'paymentId' })
  payment?: Payment;

  @Column(MONEY)
  amount!: number;

  @Column({ type: 'varchar', length: 200 })
  reason!: string;

  @Column({ type: 'varchar', length: 10 })
  status!: 'pending' | 'done' | 'failed';

  /** The provider's own ID. */
  @Column({ ...EXTERNAL_ID, nullable: true })
  providerId!: string | null;

  /** Who asked for it. */
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;
}

/** Something a provider told us through its webhook. */
@Entity('payment_events')
@Index(['provider', 'eventId'], { unique: true })
@Index(['handledAt', 'createdAt'])
@NotAudited('Only says that it is time to ask the provider. What follows is recorded with the payment')
export class PaymentEvent extends BaseEntity {
  @Column({ type: 'varchar', length: 40 })
  provider!: string;

  /** The provider's own ID, so an event that arrives twice is handled once. */
  @Column(EXTERNAL_ID)
  eventId!: string;

  @Column({ type: 'varchar', length: 100 })
  type!: string;

  /** The ID of our payment or refund. */
  @Column({ ...EXTERNAL_ID, nullable: true })
  reference!: string | null;

  @Column({ ...DATE_TIME, nullable: true })
  handledAt!: Date | null;
}
