import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Container } from '../../app/container.js';
import { deviceName } from '../../modules/auth/device.js';
import type { Device } from '../../modules/auth/login.service.js';
import type { SignedIn } from '../../modules/auth/sessions.service.js';
import { AppError, badRequest, unauthenticated } from '../../platform/errors.js';
import { defineRoute } from '../define-route.js';
import { clientField, codeField, emailField, lineOfText, linkToken, nothing, passwordField } from './fields.js';

const signedInSchema = z.object({
  status: z.literal('signed-in'),
  userId: z.uuid(),
  accessExpiresAt: z.date(),
  sessionExpiresAt: z.date().describe('When the person has to sign in again'),
  csrfToken: z.string().optional().describe('Web only. Send it as X-CSRF-Token with every change'),
  accessToken: z.string().optional().describe('Mobile only. Send it as "Authorization: Bearer <token>"'),
  refreshToken: z.string().optional().describe('Mobile only. Works once. Keep it in the secure storage of the phone'),
});
const codeNeededSchema = z.object({
  status: z.literal('code-needed'),
  challenge: z.string().describe('Send it to /auth/login/code together with the code, within 5 minutes'),
});

const refreshBody = z.strictObject({
  refreshToken: z.string().max(200).optional().describe('Mobile only. Browsers send their cookie'),
});

const tag = 'Sign-in';

export const authRoutes = [
  defineRoute({
    method: 'post',
    path: '/auth/login',
    summary: 'Sign in',
    tag,
    access: 'public',
    body: z.strictObject({ email: emailField, password: passwordField, client: clientField }),
    response: z.discriminatedUnion('status', [signedInSchema, codeNeededSchema]),
    async handler({ req, res, body }, services) {
      const result = await services.login.login(body.email, body.password, deviceOf(req, body.client));
      if ('challenge' in result) return { data: { status: 'code-needed' as const, challenge: result.challenge } };
      return { data: await startLogin(req, res, result.signedIn, services) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/auth/login/code',
    summary: 'Finish signing in with a code from the authenticator app, or a recovery code',
    tag,
    access: 'public',
    body: z.strictObject({ challenge: z.string().max(200), code: codeField, client: clientField }),
    response: signedInSchema,
    async handler({ req, res, body }, services) {
      const signedIn = await services.login.finishLogin(body.challenge, body.code, deviceOf(req, body.client));
      return { data: await startLogin(req, res, signedIn, services) };
    },
  }),

  // This and logout need no CSRF token: they change nothing but the login itself, and requests from other
  // websites are already refused. So a page that was just reloaded can call them.
  defineRoute({
    method: 'post',
    path: '/auth/refresh',
    summary: 'Get new tokens. Call it when an answer has the code TOKEN_EXPIRED',
    tag,
    access: 'public',
    body: refreshBody.extend({
      retryKey: z
        .string()
        .regex(/^[\w-]{43}$/, 'Send 32 random bytes as base64url')
        .optional()
        .describe(
          'A new random key for each refresh. Save it before sending. If the answer gets lost, the same token and key give it again, even much later',
        ),
    }),
    response: signedInSchema,
    async handler({ req, res, body }, { sessions, cookies }) {
      const { token, client } = refreshTokenOf(req, body.refreshToken, cookies);
      if (!token) throw unauthenticated();
      try {
        return { data: answer(res, await sessions.refresh(token, client, body.retryKey), cookies) };
      } catch (error) {
        if (client === 'web' && error instanceof AppError && error.status === 401) cookies.clear(res);
        throw error;
      }
    },
  }),

  defineRoute({
    method: 'post',
    path: '/auth/logout',
    summary: 'Sign out on this device. Send the refresh token, or else a valid access token',
    tag,
    access: 'public',
    body: refreshBody,
    response: nothing,
    async handler({ req, res, body }, { auth, sessions, cookies }) {
      const { token, client } = refreshTokenOf(req, body.refreshToken, cookies);
      cookies.clear(res);
      const ended = token !== undefined && (await sessions.logOut(token));
      // Never say "signed out" to an app that sent a wrong token, because its login still works. A browser has
      // just lost its cookies, whatever was in them.
      if (!ended && client === 'mobile') {
        const caller = await auth.authenticate(req);
        if (!caller) throw unauthenticated();
        await sessions.endOwn(caller.userId, caller.sessionId, 'logout');
      }
      return { data: null, message: 'Signed out' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/auth/sign-up',
    summary: 'Ask for a sign-up link',
    tag,
    access: 'public',
    body: z.strictObject({ email: emailField }),
    response: nothing,
    status: 202,
    async handler({ body }, { accounts }) {
      await accounts.requestSignUp(body.email);
      return { data: null, message: 'If this address can be used, a link is on its way' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/auth/sign-up/complete',
    summary: 'Create the account with the token from the sign-up link',
    tag,
    access: 'public',
    body: z.strictObject({ token: linkToken, name: lineOfText(100), password: passwordField, client: clientField }),
    response: signedInSchema,
    status: 201,
    async handler({ req, res, body }, services) {
      const device = deviceOf(req, body.client);
      const signedIn = await services.accounts.completeSignUp(body.token, body.name, body.password, device);
      return { data: await startLogin(req, res, signedIn, services) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/auth/invitation/accept',
    summary: 'Choose a password with the token from an invitation',
    tag,
    access: 'public',
    body: z.strictObject({ token: linkToken, password: passwordField, client: clientField }),
    response: signedInSchema,
    async handler({ req, res, body }, services) {
      const device = deviceOf(req, body.client);
      const signedIn = await services.accounts.acceptInvitation(body.token, body.password, device);
      return { data: await startLogin(req, res, signedIn, services) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/auth/forgot-password',
    summary: 'Ask for a link to choose a new password',
    tag,
    access: 'public',
    body: z.strictObject({ email: emailField }),
    response: nothing,
    status: 202,
    async handler({ body }, { accounts }) {
      await accounts.requestReset(body.email);
      return { data: null, message: 'If this address has an account, a link is on its way' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/auth/reset-password',
    summary: 'Choose a new password with the token from the link. Signs out every device',
    tag,
    access: 'public',
    body: z.strictObject({ token: linkToken, password: passwordField }),
    response: nothing,
    async handler({ body }, { accounts }) {
      await accounts.resetPassword(body.token, body.password);
      return { data: null, message: 'Your password was changed. Please sign in' };
    },
  }),
];

const deviceOf = (req: Request, client: Device['client']): Device => ({
  client,
  device: deviceName(req.get('user-agent'), req.get('x-client')),
});

/** A browser holds one login at a time. The one it had before ends, so it isn't left open. */
async function startLogin(req: Request, res: Response, signedIn: SignedIn, { cookies, sessions }: Container) {
  const previous = cookies.refreshToken(req);
  if (previous) await sessions.logOut(previous);
  return answer(res, signedIn, cookies);
}

/** Scripts in a browser can't read HttpOnly cookies, so a web answer never contains the tokens. */
function answer(res: Response, signedIn: SignedIn, cookies: Container['cookies']): z.input<typeof signedInSchema> {
  const { userId, accessToken, refreshToken, csrfToken, accessExpiresAt, expiresAt } = signedIn;
  const common = { status: 'signed-in', userId, accessExpiresAt, sessionExpiresAt: expiresAt } as const;
  if (signedIn.client === 'mobile') return { ...common, accessToken, refreshToken };
  cookies.set(res, signedIn);
  return { ...common, csrfToken };
}

function refreshTokenOf(req: Request, fromBody: string | undefined, cookies: Container['cookies']) {
  const fromCookie = cookies.refreshToken(req);
  if (fromBody && fromCookie) throw badRequest('TWO_LOGINS', 'Send the token as a cookie or in the body, not both');
  return fromCookie
    ? ({ token: fromCookie, client: 'web' } as const)
    : ({ token: fromBody, client: 'mobile' } as const);
}
