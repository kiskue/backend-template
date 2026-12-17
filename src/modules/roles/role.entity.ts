import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { UUID } from '../../platform/db/columns.js';
import { User } from '../users/user.entity.js';

@Entity('roles')
export class Role extends BaseEntity {
  @Column({ type: 'varchar', length: 40, unique: true })
  name!: string;

  @Column({ type: 'varchar', length: 200 })
  description!: string;

  /** Asks for MFA even when none of its permissions does. */
  @Column({ type: 'boolean' })
  requiresMfa!: boolean;

  /** `admin` and `user` come with the template and can't be renamed or deleted. */
  @Column({ type: 'boolean' })
  builtIn!: boolean;
}

// The links are tables of their own, and nothing is deleted by the database itself. That way every
// change goes through the audit trail.
@Entity('role_permissions')
export class RolePermission {
  @PrimaryColumn(UUID)
  roleId!: string;

  @PrimaryColumn({ type: 'varchar', length: 60 })
  permission!: string;

  @ManyToOne(() => Role)
  @JoinColumn({ name: 'roleId' })
  role?: Role;
}

@Entity('user_roles')
export class UserRole {
  @PrimaryColumn(UUID)
  userId!: string;

  @PrimaryColumn(UUID)
  roleId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  @ManyToOne(() => Role)
  @JoinColumn({ name: 'roleId' })
  role?: Role;
}
