import { Readable } from 'node:stream';
import { z } from 'zod';
import type { Container } from '../../app/container.js';
import type { PersonalData } from '../../modules/users/personal-data.js';
import { invalidField } from '../../platform/errors.js';
import { FILE } from '../../platform/http/route.js';
import { idParams } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { codeField, lineOfText, nothing, passwordField } from './fields.js';

const meSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string(),
  roles: z.array(z.string()),
  permissions: z.array(z.string()),
  mfa: z.object({
    enabled: z.boolean(),
    setupNeeded: z.boolean().describe('Until this is done, every other endpoint answers MFA_SETUP_REQUIRED'),
    recoveryCodesLeft: z.int(),
  }),
  csrfToken: z.string().optional().describe('Web only. Send it as X-CSRF-Token with every change'),
});
const sessionSchema = z.object({
  id: z.uuid(),
  current: z.boolean(),
  client: z.enum(['web', 'mobile']),
  device: z.string(),
  ip: z.string().nullable(),
  createdAt: z.date(),
  lastUsedAt: z.date(),
});
/** For what somebody else on an unlocked device must not do. */
const proofBody = z.strictObject({
  password: passwordField,
  code: codeField.optional().describe('Needed when two-step sign-in is on'),
});
async function prove(
  userId: string,
  { password, code }: z.output<typeof proofBody>,
  { passwords, mfa }: Pick<Container, 'passwords' | 'mfa'>,
): Promise<void> {
  const user = await passwords.confirm(userId, password);
  if (!user.mfaEnabledAt) return;
  if (!code) throw invalidField('code', 'Enter a code from your authenticator app');
  await mfa.verify(userId, code);
}

/** A copy of what is stored about a person, as a file they can keep. */
export const personalFile = async (userId: string, personalData: PersonalData) => ({
  data: Readable.from([JSON.stringify(await personalData.read(userId), null, 2)]),
  fileName: `personal-data-${new Date().toISOString().slice(0, 10)}.json`,
});

const recoveryCodesSchema = z.object({
  recoveryCodes: z.array(z.string()).describe('Shown only now. Each one works once'),
});

const tag = 'My account';

export const meRoutes = [
  defineRoute({
    method: 'get',
    path: '/me',
    summary: 'Who is signed in, and what they may do',
    tag,
    access: 'mfa-setup',
    response: meSchema,
    async handler({ auth }, { users, mfa, cookies }) {
      const user = await users.get(auth.userId);
      return {
        data: {
          id: user.id,
          email: user.email,
          name: user.name,
          roles: user.roles.map((role) => role.name),
          permissions: [...auth.permissions].sort(),
          mfa: {
            enabled: user.mfaEnabledAt !== null,
            setupNeeded: auth.mfaSetupNeeded,
            recoveryCodesLeft: await mfa.recoveryCodesLeft(user.id),
          },
          ...(auth.client === 'web' ? { csrfToken: cookies.csrfToken(auth.sessionId) } : {}),
        },
      };
    },
  }),

  defineRoute({
    method: 'patch',
    path: '/me',
    summary: 'Change my name',
    tag,
    access: 'signed-in',
    body: z.strictObject({ name: lineOfText(100) }),
    response: nothing,
    async handler({ auth, body }, { users }) {
      await users.rename(auth.userId, body.name);
      return { data: null, message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/password',
    summary: 'Change my password. Signs out all other devices',
    tag,
    access: 'signed-in',
    body: z.strictObject({ currentPassword: passwordField, password: passwordField }),
    response: nothing,
    async handler({ auth, body }, { accounts }) {
      await accounts.changePassword(auth, body.currentPassword, body.password);
      return { data: null, message: 'Your password was changed' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/erase',
    summary: 'Delete my account and my personal data. This cannot be undone',
    tag,
    access: 'signed-in',
    body: proofBody,
    response: nothing,
    async handler({ auth, body, res }, services) {
      await prove(auth.userId, body, services);
      await services.users.eraseOwn(auth);
      services.cookies.clear(res);
      return { data: null, message: 'Your account was deleted' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/data',
    summary: 'Download everything that is stored about me',
    tag,
    access: 'signed-in',
    body: proofBody,
    response: FILE,
    file: 'application/json',
    async handler({ auth, body }, services) {
      await prove(auth.userId, body, services);
      return personalFile(auth.userId, services.personalData);
    },
  }),

  defineRoute({
    method: 'get',
    path: '/me/sessions',
    summary: 'Devices where I am signed in',
    tag,
    access: 'signed-in',
    response: z.array(sessionSchema),
    async handler({ auth }, { sessions }) {
      const open = await sessions.list(auth.userId);
      return {
        data: open.map(({ id, client, device, ip, createdAt, rotatedAt }) => ({
          id,
          current: id === auth.sessionId,
          client,
          device,
          ip,
          createdAt,
          lastUsedAt: rotatedAt,
        })),
      };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/me/sessions',
    summary: 'Sign out on all other devices',
    tag,
    access: 'signed-in',
    response: z.object({ ended: z.int() }),
    async handler({ auth }, { sessions }) {
      return { data: { ended: await sessions.endOthers(auth.userId, auth.sessionId) } };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/me/sessions/:id',
    summary: 'Sign out on one device',
    tag,
    access: 'signed-in',
    params: idParams,
    response: nothing,
    async handler({ auth, params }, { sessions }) {
      await sessions.endOwn(auth.userId, params.id, 'ended-by-user');
      return { data: null, message: 'Signed out' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/mfa/setup',
    summary: 'Start two-step sign-in: get the secret for an authenticator app',
    tag,
    access: 'mfa-setup',
    body: z.strictObject({ password: passwordField }),
    response: z.object({ secret: z.string(), uri: z.string().describe('Show it as a QR code') }),
    async handler({ auth, body }, { mfa }) {
      return { data: await mfa.setUp(auth, body.password) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/mfa/confirm',
    summary: 'Turn two-step sign-in on with the first code. Signs out all other devices',
    tag,
    access: 'mfa-setup',
    body: z.strictObject({ code: codeField }),
    response: recoveryCodesSchema,
    async handler({ auth, body }, { mfa }) {
      return { data: { recoveryCodes: await mfa.turnOn(auth, body.code) } };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/mfa/check',
    summary: 'Enter a code again. Needed when an answer has the code MFA_REQUIRED, and valid for 5 minutes',
    tag,
    access: 'signed-in',
    body: z.strictObject({ code: codeField }),
    response: nothing,
    async handler({ auth, body }, { mfa }) {
      await mfa.checkAgain(auth, body.code);
      return { data: null };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/mfa/recovery-codes',
    summary: 'Get new recovery codes. The old ones stop working',
    tag,
    access: 'signed-in',
    body: z.strictObject({ code: codeField }),
    response: recoveryCodesSchema,
    async handler({ auth, body }, { mfa }) {
      return { data: { recoveryCodes: await mfa.newRecoveryCodes(auth, body.code) } };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/mfa/disable',
    summary: 'Turn two-step sign-in off, for example to move to another phone',
    tag,
    access: 'signed-in',
    body: z.strictObject({ password: passwordField, code: codeField }),
    response: nothing,
    async handler({ auth, body }, { mfa }) {
      await mfa.turnOff(auth, body.password, body.code);
      return { data: null, message: 'Two-step sign-in is off' };
    },
  }),
];
