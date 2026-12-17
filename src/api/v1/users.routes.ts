import { z } from 'zod';
import type { Container } from '../../app/container.js';
import { mask } from '../../modules/audit/audit-values.js';
import type { UserDetails } from '../../modules/users/users.service.js';
import { FILE } from '../../platform/http/route.js';
import { decodeCursor, idParams, pageQuery, toPage, UUID_CURSOR } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { emailField, lineOfText, nothing } from './fields.js';
import { personalFile } from './me.routes.js';

const statusSchema = z.enum(['invited', 'active', 'disabled', 'erased']);
const userSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string(),
  status: statusSchema,
  roles: z.array(z.object({ id: z.uuid(), name: z.string() })),
  mfaEnabled: z.boolean(),
  lastLoginAt: z.date().nullable(),
  createdAt: z.date(),
});

const toUser = ({ mfaEnabledAt, ...user }: UserDetails): z.input<typeof userSchema> => ({
  ...user,
  mfaEnabled: mfaEnabledAt !== null,
});

/** For every answer with the personal data of somebody else. */
async function see(id: string, { users, audit }: Pick<Container, 'users' | 'audit'>) {
  const user = await users.get(id);
  await audit.record({ action: 'viewed', entity: 'users', entityId: id });
  return toUser(user);
}

const tag = 'Users';

export const userRoutes = [
  defineRoute({
    method: 'get',
    path: '/users',
    summary: 'List users, newest first. This is recorded in the audit trail',
    tag,
    access: { permission: 'users.read' },
    query: pageQuery.extend({
      search: z.string().trim().min(2).max(100).optional().describe('Start of the email address or name'),
      status: statusSchema.optional(),
    }),
    response: z.array(userSchema),
    paged: true,
    async handler({ query: { cursor, limit, ...filter } }, { users, audit }) {
      const rows = await users.list({ ...filter, limit, before: decodeCursor(cursor, UUID_CURSOR) });
      const { data, nextCursor } = toPage(rows, limit, (user) => user.id);
      const { search, status } = filter;
      const details = {
        people: data.length,
        ...(search ? { search: mask(search) } : {}),
        ...(status ? { status } : {}),
      };
      if (data.length > 0) await audit.record({ action: 'viewed', entity: 'users', details });
      return { data: data.map(toUser), nextCursor };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/users/:id',
    summary: 'See one user. This is recorded in the audit trail',
    tag,
    access: { permission: 'users.read' },
    params: idParams,
    response: userSchema,
    async handler({ params }, services) {
      return { data: await see(params.id, services) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/users',
    summary: 'Invite someone. They get an email with a link to choose a password',
    tag,
    access: { permission: 'users.write' },
    body: z.strictObject({ email: emailField, name: lineOfText(100) }),
    response: userSchema,
    status: 201,
    async handler({ body }, { users }) {
      const id = await users.invite(body.email, body.name);
      return { data: toUser(await users.get(id)), message: 'Invitation sent' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/users/:id/invitation',
    summary: 'Send the invitation again',
    tag,
    access: { permission: 'users.write' },
    params: idParams,
    response: nothing,
    async handler({ params }, { users }) {
      await users.inviteAgain(params.id);
      return { data: null, message: 'Invitation sent' };
    },
  }),

  defineRoute({
    method: 'patch',
    path: '/users/:id',
    summary:
      'Change a name, or disable and enable an account. Disabling signs the person out at once. Enabling sends a link to choose a new password, because the old one no longer works',
    tag,
    access: { permission: 'users.write' },
    params: idParams,
    body: z.strictObject({ name: lineOfText(100).optional(), disabled: z.boolean().optional() }),
    response: userSchema,
    async handler({ auth, params, body }, services) {
      await services.users.update(auth, params.id, body);
      return { data: await see(params.id, services), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'put',
    path: '/users/:id/roles',
    summary: 'Give someone exactly these roles. Everyone also keeps the role "user"',
    tag,
    access: { permission: 'roles.write', recentMfa: true },
    params: idParams,
    body: z.strictObject({ roleIds: z.array(z.uuid()).max(50) }),
    response: userSchema,
    async handler({ auth, params, body }, services) {
      await services.roles.setRoles(auth, params.id, body.roleIds);
      return { data: await see(params.id, services), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/users/:id/sessions',
    summary: 'Sign someone out everywhere',
    tag,
    access: { permission: 'users.write' },
    params: idParams,
    response: nothing,
    async handler({ auth, params }, { users }) {
      await users.signOutEverywhere(auth, params.id);
      return { data: null, message: 'Signed out' };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/users/:id/mfa',
    summary: 'Turn off two-step sign-in for someone who lost their phone and codes. First make sure it is them',
    tag,
    access: { permission: 'users.write', recentMfa: true },
    params: idParams,
    response: nothing,
    async handler({ auth, params }, { users }) {
      await users.removeMfa(auth, params.id);
      return { data: null, message: 'Two-step sign-in is off' };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/users/:id/data',
    summary: 'Download everything that is stored about someone who asked for it. First make sure it is them',
    tag,
    access: { permission: 'users.export', recentMfa: true },
    params: idParams,
    response: FILE,
    file: 'application/json',
    async handler({ params }, { users, personalData }) {
      const { id } = await users.get(params.id);
      return personalFile(id, personalData);
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/users/:id',
    summary: "Erase someone's account and personal data. This cannot be undone",
    tag,
    access: { permission: 'users.write', recentMfa: true },
    params: idParams,
    response: nothing,
    async handler({ auth, params }, { users }) {
      await users.erase(auth, params.id);
      return { data: null, message: 'The account was erased' };
    },
  }),
];
