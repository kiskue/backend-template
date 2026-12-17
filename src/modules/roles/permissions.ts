/**
 * Everything a role can be allowed to do. Routes name one of these, and anything not listed is refused.
 * With `mfa`, everyone who has the permission must use two-step sign-in.
 */
export const PERMISSIONS = {
  'users.read': { description: 'See users and their roles' },
  'users.write': { description: 'Invite, change and disable users', mfa: true },
  'users.export': { description: 'Download everything that is stored about a person', mfa: true },
  'roles.read': { description: 'See roles and permissions' },
  'roles.write': { description: 'Create roles and give them to users', mfa: true },
  'audit.read': { description: 'Search the audit trail' },
  'audit.export': { description: 'Export the audit trail', mfa: true },
  'payments.read': { description: 'See all payments and refunds' },
  'payments.refund': { description: 'Give money back to customers', mfa: true },
  'products.write': { description: 'Add, change and delete products' }, // sample
  'orders.read': { description: 'See the orders of all customers' }, // sample
  // New modules go above this line
} as const satisfies Record<string, { description: string; mfa?: true }>;

export type Permission = keyof typeof PERMISSIONS;

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];
export const isPermission = (name: string): name is Permission => name in PERMISSIONS;
export const needsMfa = (name: string): boolean => isPermission(name) && 'mfa' in PERMISSIONS[name];
