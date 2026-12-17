import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response, Router } from 'express';
import { forbidden, unauthenticated } from '../errors.js';
import { addressKey, type Limit, type RateLimiter } from '../security/rate-limiter.js';
import { readJson } from './body.js';
import type { Answer, Idempotency } from './idempotency.js';
import type { SuccessBody } from './respond.js';
import type { Access, AuthContext, Reply, Route } from './route.js';
import type { UploadReader } from './upload.js';
import { parseInput } from './validate.js';

export interface Authenticator {
  /** The caller, or null when the request carries no login at all. Throws when the login is not valid. */
  authenticate(req: Request): Promise<AuthContext | null>;
  /** Called when a signed-in user is refused something, such as "GET /users", so it can be recorded. */
  refused?(auth: AuthContext, what: string): Promise<void>;
}

export interface RouteDeps<Services> {
  auth: Authenticator;
  limiter: RateLimiter;
  uploads: Pick<UploadReader, 'read'>;
  idempotency: Pick<Idempotency, 'once'>;
  services: Services;
}

/** Mobile carriers put many people behind one address, so this one is generous. */
export const PER_ADDRESS: Limit = { name: 'address', max: 1200, windowSeconds: 60, whenUnavailable: 'allow' };
const PER_USER: Limit = { name: 'user', max: 300, windowSeconds: 60, whenUnavailable: 'allow' };
const UPLOADS: Limit = { name: 'upload', max: 30, windowSeconds: 60, whenUnavailable: 'allow' };
/** In kilobytes, so 2 GB a day. Files stay, so without this one person could fill the disk. */
const STORED: Limit = { name: 'stored', max: 2_000_000, windowSeconds: 86_400, whenUnavailable: 'allow' };

const MFA_VALID_MS = 5 * 60_000;

export function mountRoutes<Services>(
  router: Router,
  routes: readonly Route<Services>[],
  deps: RouteDeps<Services>,
): void {
  for (const [position, route] of routes.entries()) {
    const first = routes.slice(0, position).find((other) => answersFor(other, route));
    if (first) {
      throw new Error(`${nameOf(route)} never gets a request, because ${nameOf(first)} comes first and fits it too`);
    }
    if (route.idempotent && (route.access === 'public' || route.uploads || route.file)) {
      throw new Error(`${route.path} can only be idempotent with a login, and without files`);
    }
    router[route.method](route.path, async (req, res) => {
      await deps.limiter.consume(PER_ADDRESS, addressKey(req.ip));
      const auth = await authorize(route, req, deps);
      const params = parseInput(route.params, req.params);
      const query = parseInput(route.query, req.query);
      const sender = auth?.userId ?? addressKey(req.ip);
      if (route.uploads && req.is('multipart/form-data')) await deps.limiter.consume(UPLOADS, sender);
      const form = route.uploads && (await deps.uploads.read(req, res, route.uploads));
      try {
        const body = route.body ? parseInput(route.body, form ? form.fields : readJson(req)) : undefined;
        const uploads = await form?.keep();
        const kilobytes = Object.values(uploads ?? {}).reduce(
          (sum, file) => sum + Math.ceil((file?.size ?? 0) / 1000),
          0,
        );
        if (kilobytes > 0) await deps.limiter.consume(STORED, sender, undefined, kilobytes);
        const handle = (newId?: string) =>
          route.handler({ params, query, body, uploads, auth, newId, req, res }, deps.services);
        if (route.file) return await sendFile(res, route.file, await handle());
        if (!route.idempotent || !auth) return sendJson(res, toAnswer(route, await handle()));
        const content = [req.method, `${req.baseUrl}${req.path}`, query, body];
        const request = { userId: auth.userId, key: req.get('idempotency-key'), content };
        const answer = await deps.idempotency.once(request, async (newId) => toAnswer(route, await handle(newId)));
        if (answer.again) res.set('Idempotent-Replayed', 'true');
        sendJson(res, answer);
      } finally {
        await form?.close();
      }
    });
  }
}

type Address = Pick<Route, 'method' | 'path'>;
const nameOf = ({ method, path }: Address) => `${method.toUpperCase()} ${path}`;

/** For example `/orders/:id`, which also fits `/orders/open`. Express takes the first one. */
const answersFor = (first: Address, { method, path }: Address) =>
  first.method === method && new RegExp(`^${first.path.replace(/:\w+/g, '[^/]+')}$`, 'i').test(path);

async function authorize<Services>(
  route: Route<Services>,
  req: Request,
  deps: RouteDeps<Services>,
): Promise<AuthContext | null> {
  if (route.access === 'public') return null;
  const auth = await deps.auth.authenticate(req);
  if (!auth) throw unauthenticated();
  await deps.limiter.consume(PER_USER, auth.userId);
  try {
    assertAllowed(route.access, auth);
  } catch (error) {
    await deps.auth.refused?.(auth, nameOf(route));
    throw error;
  }
  return auth;
}

/** Throws unless the caller may use something protected by `access`. */
export function assertAllowed(access: Access, auth: AuthContext, now = Date.now()): void {
  if (access === 'public' || access === 'mfa-setup') return;
  if (auth.mfaSetupNeeded) throw forbidden('MFA_SETUP_REQUIRED', 'Set up two-step sign-in first');
  if (access === 'signed-in') return;
  if (!auth.permissions.has(access.permission)) throw forbidden();
  if (access.recentMfa && (!auth.mfaAt || now - auth.mfaAt.getTime() > MFA_VALID_MS)) {
    throw forbidden('MFA_REQUIRED', 'Enter a code from your authenticator app to continue');
  }
}

function toAnswer(route: Pick<Route, 'response' | 'paged' | 'status'>, reply: Reply): Answer {
  const body: SuccessBody = {
    success: true,
    message: reply.message ?? 'OK',
    data: route.response.parse(reply.data),
    ...(route.paged ? { meta: { nextCursor: reply.nextCursor ?? null } } : {}),
  };
  return { status: reply.status ?? route.status ?? 200, body };
}

function sendJson(res: Response, { status, body }: Answer): void {
  res.status(status).json(body);
}

function sendFile(res: Response, type: string, reply: Reply): Promise<void> {
  res.attachment(reply.fileName).type(type);
  return pipeline(reply.data as Readable, res);
}
