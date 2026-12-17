import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { DATE_TIME, HASH, UUID } from '../../platform/db/columns.js';
import { NotAudited, Personal, Secret } from '../../platform/db/policy.js';
import { User } from '../users/user.entity.js';

export type Client = 'web' | 'mobile';
export type EndReason =
  | 'logout'
  | 'ended-by-user'
  | 'ended-by-admin'
  | 'too-many'
  | 'password-changed'
  | 'mfa-changed'
  | 'token-reused'
  | 'account-closed';

/** One signed-in device. */
@Entity('sessions')
@Index(['userId', 'endedAt'])
@Index(['expiresAt'])
@NotAudited('Every sign-in and sign-out is recorded as an event')
export class Session extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'varchar', length: 6 })
  client!: Client;

  /** Such as "Chrome on Windows". */
  @Column({ type: 'varchar', length: 80 })
  device!: string;

  @Personal()
  @Column({ type: 'varchar', length: 45, nullable: true })
  ip!: string | null;

  /** Which refresh token is the current one. The token itself is not stored, see TokenService. */
  @Column({ type: 'int', unsigned: true })
  rotation!: number;

  @Secret()
  @Column({ type: 'char', length: 32 })
  salt!: string;

  @Column(DATE_TIME)
  rotatedAt!: Date;

  /** Of the key that came with the last refresh. Whoever has it may ask for that answer again. */
  @Secret()
  @Column({ ...HASH, nullable: true })
  retryKeyHash!: string | null;

  @Column(DATE_TIME)
  expiresAt!: Date;

  @Column({ ...DATE_TIME, nullable: true })
  mfaAt!: Date | null;

  @Column({ ...DATE_TIME, nullable: true })
  endedAt!: Date | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  endReason!: EndReason | null;
}
