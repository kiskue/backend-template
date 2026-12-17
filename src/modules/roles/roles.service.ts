import { type DataSource, type EntityManager, In } from 'typeorm';
import { dbErrorCode } from '../../platform/db/data-source.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { conflict, forbidden, invalidField, notFound } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import { User } from '../users/user.entity.js';
import { ALL_PERMISSIONS, isPermission, type Permission } from './permissions.js';
import { Role, RolePermission, UserRole } from './role.entity.js';

/** Can do everything, including what is added later. Its permissions are not stored. */
export const ADMIN = 'admin';
/** Everyone gets this one. It starts without permissions. */
export const BASIC = 'user';

const BUILT_IN = [
  { name: ADMIN, description: 'Can do everything', requiresMfa: true },
  { name: BASIC, description: 'Every account has this role', requiresMfa: false },
];

export interface RoleInput {
  name: string;
  description: string;
  requiresMfa: boolean;
  permissions: Permission[];
}

export type RoleDetails = RoleInput & { id: string; builtIn: boolean; users: number };

type Caller = Pick<AuthContext, 'userId' | 'permissions'>;

export class RolesService {
  constructor(private readonly db: DataSource) {}

  async list(): Promise<RoleDetails[]> {
    const { manager } = this.db;
    const roles = await manager.find(Role, { order: { name: 'ASC' } });
    const granted = await manager.find(RolePermission);
    const counts = await manager
      .createQueryBuilder(UserRole, 'link')
      .select('link.roleId', 'roleId')
      .addSelect('COUNT(*)', 'users')
      .groupBy('link.roleId')
      .getRawMany<{ roleId: string; users: number | string }>();
    return roles.map((role) => ({
      id: role.id,
      name: role.name,
      description: role.description,
      requiresMfa: role.requiresMfa,
      builtIn: role.builtIn,
      permissions: permissionsIn([role], granted),
      users: Number(counts.find((count) => count.roleId === role.id)?.users ?? 0),
    }));
  }

  async create(caller: Caller, { permissions, ...values }: RoleInput): Promise<string> {
    assertHasAll(caller, permissions);
    return inTransaction(this.db, async (tx) => {
      const role = await tx.save(Object.assign(new Role(), values, { builtIn: false }));
      await this.setPermissions(tx, role.id, permissions);
      return role.id;
    });
  }

  async update(caller: Caller, id: string, { permissions, ...values }: Partial<RoleInput>): Promise<void> {
    await inTransaction(this.db, async (tx) => {
      const role = await lockById(tx, Role, id);
      if (!role) throw notFound('Role');
      const renamed = values.name !== undefined && values.name !== role.name;
      if (role.name === ADMIN || (role.builtIn && renamed)) {
        throw conflict('BUILT_IN_ROLE', `The role "${role.name}" comes with the system and can't be changed like this`);
      }
      assertHasAll(caller, await this.permissionsOfRoles(tx, [role]));
      await tx.save(Object.assign(role, values));
      if (permissions) {
        assertHasAll(caller, permissions);
        await this.setPermissions(tx, id, permissions);
      }
    });
  }

  /** Refused while people have the role, so nobody loses access without someone deciding it. */
  async remove(caller: Caller, id: string): Promise<void> {
    await inTransaction(this.db, async (tx) => {
      const role = await lockById(tx, Role, id);
      if (!role) throw notFound('Role');
      if (role.builtIn) throw conflict('BUILT_IN_ROLE', `The role "${role.name}" can't be deleted`);
      assertHasAll(caller, await this.permissionsOfRoles(tx, [role]));
      const users = await tx.countBy(UserRole, { roleId: id });
      if (users > 0) {
        throw conflict('ROLE_IN_USE', 'Take this role away from everyone first', { error: { users } });
      }
      await this.setPermissions(tx, id, []);
      await tx.remove(role);
    });
  }

  /** Gives a user exactly these roles, plus the basic one that everyone has. */
  async setRoles(caller: Caller, userId: string, roleIds: string[]): Promise<void> {
    if (userId === caller.userId) throw forbidden('OWN_ACCOUNT', "You can't change your own roles");
    await inTransaction(this.db, async (tx) => {
      const user = await lockById(tx, User, userId);
      if (!user || user.status === 'erased') throw notFound('User');
      await this.assertCanManage(tx, caller, userId);
      const wanted = await tx.findBy(Role, [{ id: In(roleIds) }, { name: BASIC }]);
      if (roleIds.some((id) => !wanted.some((role) => role.id === id))) {
        throw invalidField('roleIds', 'One of these roles does not exist');
      }
      assertHasAll(caller, await this.permissionsOfRoles(tx, wanted));
      const current = await tx.findBy(UserRole, { userId });
      const lost = current.filter((link) => !wanted.some((role) => role.id === link.roleId));
      if (lost.length > 0) await this.keepOneAdmin(tx, userId);
      await tx.remove(lost);
      const added = wanted.filter((role) => !current.some((link) => link.roleId === role.id));
      await tx.save(added.map((role) => Object.assign(new UserRole(), { userId, roleId: role.id })));
    });
  }

  async add(tx: EntityManager, userId: string, name: typeof ADMIN | typeof BASIC): Promise<void> {
    const role = await tx.findOneBy(Role, { name });
    if (!role) throw new Error(`The role "${name}" is missing. Run: npm run db:migrate`);
    if (await tx.existsBy(UserRole, { userId, roleId: role.id })) return;
    await tx.save(Object.assign(new UserRole(), { userId, roleId: role.id }));
  }

  /**
   * Stops someone from disabling, erasing or taking over an account that can do more than they can
   * themselves.
   */
  async assertCanManage(tx: EntityManager, caller: Caller, userId: string): Promise<void> {
    const links = await tx.find(UserRole, { where: { userId }, relations: { role: true } });
    const roles = links.flatMap((link) => link.role ?? []);
    assertHasAll(caller, await this.permissionsOfRoles(tx, roles));
  }

  /**
   * Call this before someone loses the admin role or their account. The lock makes two admins who
   * remove each other at the same moment take turns.
   */
  async keepOneAdmin(tx: EntityManager, userId: string): Promise<void> {
    const admin = await tx.findOneOrFail(Role, { where: { name: ADMIN }, lock: { mode: 'pessimistic_write' } });
    if (!(await tx.existsBy(UserRole, { userId, roleId: admin.id }))) return;
    const others = await tx
      .createQueryBuilder(UserRole, 'link')
      .innerJoin(User, 'user', "user.id = link.userId AND user.status = 'active'")
      .where('link.roleId = :roleId AND link.userId <> :userId', { roleId: admin.id, userId })
      .getCount();
    if (others === 0) throw conflict('LAST_ADMIN', 'This is the only admin. Make someone else an admin first');
  }

  private async permissionsOfRoles(tx: EntityManager, roles: Role[]): Promise<Permission[]> {
    return permissionsIn(roles, await tx.findBy(RolePermission, { roleId: In(roles.map((role) => role.id)) }));
  }

  private async setPermissions(tx: EntityManager, roleId: string, permissions: Permission[]): Promise<void> {
    const current = await tx.findBy(RolePermission, { roleId });
    const names = new Set<string>(permissions);
    await tx.remove(current.filter((row) => !names.has(row.permission)));
    const added = [...names].filter((name) => !current.some((row) => row.permission === name));
    await tx.save(added.map((permission) => Object.assign(new RolePermission(), { roleId, permission })));
  }
}

/** Names that the code no longer knows are left out. */
function permissionsIn(roles: Role[], granted: RolePermission[]): Permission[] {
  if (roles.some((role) => role.name === ADMIN)) return ALL_PERMISSIONS;
  const ids = new Set(roles.map((role) => role.id));
  const names = new Set(granted.filter((row) => ids.has(row.roleId)).map((row) => row.permission));
  return [...names].filter(isPermission).sort();
}

/** Nobody can give away or take away more than they have, so nobody can raise their own rights. */
function assertHasAll(caller: Caller, permissions: Permission[]): void {
  const missing = permissions.filter((permission) => !caller.permissions.has(permission));
  if (missing.length > 0) throw forbidden('MORE_ACCESS_NEEDED', 'This needs permissions that you do not have');
}

/** Adds the roles that the code relies on. Runs after the database is updated, and is safe to repeat. */
export async function addBuiltInRoles(db: DataSource): Promise<void> {
  for (const values of BUILT_IN) {
    if (await db.getRepository(Role).existsBy({ name: values.name })) continue;
    try {
      await inTransaction(db, (tx) => tx.save(Object.assign(new Role(), values, { builtIn: true })));
    } catch (error) {
      // Another deploy added it at the same moment.
      if (dbErrorCode(error) !== 'ER_DUP_ENTRY') throw error;
    }
  }
}
