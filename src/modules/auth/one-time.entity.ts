import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { DATE_TIME, EMAIL, HASH, UUID } from '../../platform/db/columns.js';
import { NotAudited, Personal, Secret } from '../../platform/db/policy.js';
import { User } from '../users/user.entity.js';

export type LinkPurpose = 'sign-up' | 'invitation' | 'reset-password';

/** A link sent by email. Deleted as soon as it is used. */
@Entity('one_time_links')
@Index(['email', 'purpose'])
@Index(['expiresAt'])
@NotAudited('What the link is used for is recorded')
export class OneTimeLink extends BaseEntity {
  @Column({ type: 'varchar', length: 20 })
  purpose!: LinkPurpose;

  @Personal()
  @Column(EMAIL)
  email!: string;

  @Secret()
  @Column({ ...HASH, unique: true })
  tokenHash!: string;

  @Column(DATE_TIME)
  expiresAt!: Date;
}

/** Lets somebody in who lost their phone. Deleted as soon as it is used. */
@Entity('recovery_codes')
@Index(['userId', 'codeHash'], { unique: true })
@NotAudited('Creating and using codes is recorded as an event')
export class RecoveryCode extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Secret()
  @Column(HASH)
  codeHash!: string;
}
