import { type DataSource, Not } from 'typeorm';
import { cell } from '../audit/audit-reader.js';
import { ALL_PERMISSIONS } from '../roles/permissions.js';
import { Role, RolePermission, UserRole } from '../roles/role.entity.js';
import { ADMIN } from '../roles/roles.service.js';
import { User } from './user.entity.js';

const UNUSED_DAYS = 90;
const COLUMNS = ['name', 'email', 'status', 'roles', 'may', 'twoStepSignIn', 'lastLogin', 'created', 'look'] as const;

export interface AccessReview {
  /** For a spreadsheet: everyone who may do more than a normal customer. */
  csv: string;
  withAccess: number;
  /** Accounts without any permission. They are only counted. */
  others: number;
}

/** Who can do what, for the regular check whether everyone still needs it (ISO 27001, A 5.18). */
export async function reviewAccess(db: DataSource, now = new Date()): Promise<AccessReview> {
  const { manager } = db;
  const roles = await manager.find(Role);
  const granted = await manager.find(RolePermission);
  const permissionsOf = (role: Role) =>
    role.name === ADMIN
      ? ALL_PERMISSIONS
      : granted.filter((one) => one.roleId === role.id).map(({ permission }) => permission);
  const useful = roles.filter((role) => permissionsOf(role).length > 0);

  const rows: string[] = [];
  const people = new Map<string, { user: User; roles: Role[] }>();
  for (const role of useful) {
    const links = await manager.find(UserRole, { where: { roleId: role.id }, relations: { user: true } });
    for (const { user } of links) {
      if (!user || user.status === 'erased') continue;
      const person = people.get(user.id) ?? { user, roles: [] };
      person.roles.push(role);
      people.set(user.id, person);
    }
  }
  const sorted = [...people.values()].sort((a, b) => a.user.name.localeCompare(b.user.name));
  for (const { user, roles: theirs } of sorted) {
    const may = [...new Set(theirs.flatMap(permissionsOf))].sort();
    const values: Record<(typeof COLUMNS)[number], unknown> = {
      name: user.name,
      email: user.email,
      status: user.status,
      roles: theirs.map((role) => role.name).join(' '),
      may: theirs.some((role) => role.name === ADMIN) ? 'everything' : may.join(' '),
      twoStepSignIn: user.mfaEnabledAt ? 'on' : 'off',
      lastLogin: user.lastLoginAt,
      created: user.createdAt,
      look: remarks(user, now),
    };
    rows.push(COLUMNS.map((column) => cell(values[column])).join(','));
  }
  const all = await manager.countBy(User, { status: Not('erased') });
  // The mark at the start tells Excel that the text is UTF-8.
  const csv = `\uFEFF${[COLUMNS.join(','), ...rows].join('\r\n')}\r\n`;
  return { csv, withAccess: people.size, others: all - people.size };
}

function remarks({ status, mfaEnabledAt, lastLoginAt, createdAt }: User, now: Date): string {
  if (status === 'disabled') return 'disabled, so the roles can be taken away';
  const unusedDays = Math.floor((now.getTime() - (lastLoginAt ?? createdAt).getTime()) / 86_400_000);
  return [
    ...(unusedDays > UNUSED_DAYS ? [`not used for ${unusedDays} days`] : []),
    ...(mfaEnabledAt ? [] : ['no two-step sign-in']),
  ].join(', ');
}
