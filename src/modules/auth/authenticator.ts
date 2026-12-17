import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import passport from 'passport';
import { Strategy as JwtStrategy } from 'passport-jwt';
import { setActor } from '../../platform/context.js';
import { AppError, unauthenticated } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import type { SocketAuthenticator } from '../../platform/realtime/realtime-server.js';
import type { RateLimiter } from '../../platform/security/rate-limiter.js';
import type { AuditService } from '../audit/audit.service.js';
import type { SessionCookies } from './cookies.js';
import type { KeyStore } from './keys.js';
import { sessionEnded, type SessionsService } from './sessions.service.js';
import type { TokenService } from './tokens.js';

interface Claims {
  sub: string;
  sid: string;
  exp: number;
}

export interface JwtAuthenticatorParts {
  keys: KeyStore;
  tokens: TokenService;
  cookies: SessionCookies;
  sessions: SessionsService;
  limiter: RateLimiter;
  audit: AuditService;
}

/** Finds out who sends a request. Passport checks the token, then the session must still be open. */
export class JwtAuthenticator implements SocketAuthenticator {
  private readonly passport = new passport.Passport();

  constructor(private readonly parts: JwtAuthenticatorParts) {
    const { keys, tokens, cookies } = parts;
    this.passport.use(
      new JwtStrategy(
        {
          jwtFromRequest: (req: Request) => cookies.read(req)?.accessToken ?? null,
          secretOrKeyProvider: (_req, token: string, done) => {
            const id = keyIdOf(token);
            if (id === undefined) return done(tokenInvalid());
            const key = keys.publicKey(id);
            // The library takes a KeyObject. Only its types don't say so.
            if (key) done(null, key as never);
            // Its key was replaced, so the app has to get a new token, as if this one had expired.
            else done(tokenExpired());
          },
          // Fixed here. What the token says about itself is never believed.
          algorithms: ['RS256'],
          issuer: tokens.issuer,
          audience: tokens.audience,
        },
        (claims: Claims, done) => done(null, claims),
      ),
    );
  }

  async authenticate(req: Request): Promise<AuthContext | null> {
    const { cookies } = this.parts;
    const credentials = cookies.read(req);
    if (!credentials) {
      // The browser throws the short-lived cookie away by itself. The session can still be refreshed.
      if (cookies.refreshToken(req)) throw tokenExpired();
      return null;
    }
    const { sub: userId, sid: sessionId, exp } = await this.verifyToken(req);
    const auth = await this.reload({ userId, sessionId, tokenExpiresAt: new Date(exp * 1000) });
    if (credentials.from === 'cookie') cookies.checkCsrf(req, sessionId);
    return auth;
  }

  async reload(login: Pick<AuthContext, 'userId' | 'sessionId' | 'tokenExpiresAt'>): Promise<AuthContext> {
    const { userId, sessionId, tokenExpiresAt } = login;
    const rights = await this.parts.sessions.load(sessionId);
    if (rights?.userId !== userId) throw sessionEnded();
    setActor({ type: 'user', id: userId }, sessionId);
    return { ...rights, tokenExpiresAt };
  }

  /** Once per person and route in 15 minutes, so trying the same thing again doesn't fill the history. */
  async refused({ userId }: AuthContext, what: string): Promise<void> {
    const { limiter, audit } = this.parts;
    if (!(await limiter.isFirst('refused', `${userId}:${what}`, 900))) return;
    await audit.record({ action: 'access.refused', entity: 'users', entityId: userId, details: { route: what } });
  }

  private verifyToken(req: Request): Promise<Claims> {
    return new Promise((resolve, reject) => {
      const check = this.passport.authenticate(
        'jwt',
        { session: false },
        (error: unknown, claims: Claims | false | undefined, info: unknown) => {
          if (error instanceof Error) reject(error);
          else if (claims) resolve(claims);
          else if (info instanceof AppError) reject(info);
          else reject(info instanceof jwt.TokenExpiredError ? tokenExpired() : tokenInvalid());
        },
      ) as (req: Request, res: Response, next: (error: unknown) => void) => void;
      check(req, req.res as Response, reject);
    });
  }
}

/** Which key it says it was signed with. Throws nothing, because anyone can send anything. */
function keyIdOf(token: string): string | undefined {
  try {
    return jwt.decode(token, { complete: true })?.header.kid;
  } catch {
    return undefined;
  }
}

const tokenExpired = () => unauthenticated('TOKEN_EXPIRED', 'Refresh your session and try again');
const tokenInvalid = () => unauthenticated('TOKEN_INVALID', 'Please sign in again');
