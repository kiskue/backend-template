import { z } from 'zod';
import { ALL_PERMISSIONS, type Permission, PERMISSIONS, needsMfa } from '../../modules/roles/permissions.js';
import { notFound } from '../../platform/errors.js';
import { idParams } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { lineOfText, nothing } from './fields.js';

const permissionSchema = z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]]);
const roleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  requiresMfa: z.boolean(),
  builtIn: z.boolean(),
  permissions: z.array(permissionSchema),
  users: z.int().describe('How many people have this role'),
});
const roleBody = z.strictObject({
  name: lineOfText(40),
  description: lineOfText(200),
  requiresMfa: z.boolean().describe('Two-step sign-in is always needed for some permissions, see /permissions'),
  permissions: z.array(permissionSchema),
});

const tag = 'Roles';

export const roleRoutes = [
  defineRoute({
    method: 'get',
    path: '/permissions',
    summary: 'Everything a role can be allowed to do',
    tag,
    access: { permission: 'roles.read' },
    response: z.array(z.object({ name: permissionSchema, description: z.string(), requiresMfa: z.boolean() })),
    handler: () => ({
      data: ALL_PERMISSIONS.map((name) => ({
        name,
        description: PERMISSIONS[name].description,
        requiresMfa: needsMfa(name),
      })),
    }),
  }),

  defineRoute({
    method: 'get',
    path: '/roles',
    summary: 'List roles',
    tag,
    access: { permission: 'roles.read' },
    response: z.array(roleSchema),
    async handler(_input, { roles }) {
      return { data: await roles.list() };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/roles',
    summary: 'Create a role. You can only give permissions that you have yourself',
    tag,
    access: { permission: 'roles.write', recentMfa: true },
    body: roleBody,
    response: roleSchema,
    status: 201,
    async handler({ auth, body }, { roles }) {
      const id = await roles.create(auth, body);
      return { data: findRole(await roles.list(), id), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'patch',
    path: '/roles/:id',
    summary: 'Change a role. It takes effect on the next request of everyone who has it',
    tag,
    access: { permission: 'roles.write', recentMfa: true },
    params: idParams,
    body: roleBody.partial(),
    response: roleSchema,
    async handler({ auth, params, body }, { roles }) {
      await roles.update(auth, params.id, body);
      return { data: findRole(await roles.list(), params.id), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/roles/:id',
    summary: 'Delete a role that nobody has',
    tag,
    access: { permission: 'roles.write', recentMfa: true },
    params: idParams,
    response: nothing,
    async handler({ auth, params }, { roles }) {
      await roles.remove(auth, params.id);
      return { data: null, message: 'Deleted' };
    },
  }),
];

function findRole<Role extends { id: string }>(list: Role[], id: string): Role {
  const role = list.find((item) => item.id === id);
  if (!role) throw notFound('Role');
  return role;
}
