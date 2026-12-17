import { Column, Entity } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { DATE_TIME, EMAIL, encrypted } from '../../platform/db/columns.js';
import { Personal, Secret, Unlogged } from '../../platform/db/policy.js';

/** `invited`: has no password yet. `erased`: personal data was removed, only the ID is left. */
export type UserStatus = 'invited' | 'active' | 'disabled' | 'erased';

@Entity('users')
export class User extends BaseEntity {
  /** Trimmed and in lower case, so one address is always one account. */
  @Personal()
  @Column({ ...EMAIL, unique: true })
  email!: string;

  @Personal()
  @Column({ type: 'varchar', length: 100 })
  name!: string;

  @Column({ type: 'varchar', length: 10 })
  status!: UserStatus;

  @Secret()
  @Column({ type: 'varchar', length: 255, nullable: true })
  passwordHash!: string | null;

  @Secret()
  @Column({ type: 'varchar', length: 255, nullable: true, transformer: encrypted('users.mfaSecret') })
  mfaSecret!: string | null;

  /** Null while MFA is off, also when somebody started the setup but didn't finish it. */
  @Column({ ...DATE_TIME, nullable: true })
  mfaEnabledAt!: Date | null;

  /** The 30-second period of the last accepted code, so the same code can't be used twice. */
  @Unlogged()
  @Column({ type: 'int', unsigned: true, nullable: true })
  mfaLastStep!: number | null;

  @Unlogged()
  @Column({ ...DATE_TIME, nullable: true })
  lastLoginAt!: Date | null;
}

/** A user without a password yet, plus whatever is already known. */
export const newUser = (values: Pick<User, 'email' | 'name'> & Partial<User>): User =>
  Object.assign(new User(), {
    status: 'invited',
    passwordHash: null,
    mfaSecret: null,
    mfaEnabledAt: null,
    mfaLastStep: null,
    lastLoginAt: null,
    ...values,
  });
