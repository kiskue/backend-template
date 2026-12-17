import type { CookieOptions, Request, Response } from 'express';
import type { AppConfig } from '../../platform/config/config.js';
import { safeEqual } from '../../platform/crypto.js';
import { badRequest, forbidden } from '../../platform/errors.js';
import { SAFE_METHODS } from '../../platform/http/security.js';
import type { SignedIn } from './sessions.service.js';
import type { TokenService } from './tokens.js';

export interface Credentials {
  from: 'header' | 'cookie';
  accessToken: string;
}

/** Login cookies for web front ends, and the CSRF check that goes with them. */
export class SessionCookies {
  private readonly secure: boolean;
  private readonly names: { access: string; refresh: string; csrf: string };

  constructor(
    config: AppConfig,
    private readonly tokens: TokenService,
  ) {
    this.secure = config.app.publicUrl.startsWith('https://');
    // Browsers only accept "__Host-" cookies from this exact host over https, so another subdomain
    // can't plant one. That prefix needs https, which a local server doesn't have.
    const prefix = this.secure ? '__Host-' : '';
    this.names = { access: `${prefix}access`, refresh: `${prefix}refresh`, csrf: `${prefix}csrf` };
  }

  set(res: Response, signedIn: SignedIn): void {
    const { access, refresh, csrf } = this.names;
    res.cookie(access, signedIn.accessToken, this.options(signedIn.accessExpiresAt));
    res.cookie(refresh, signedIn.refreshToken, this.options(signedIn.expiresAt));
    // Readable, because a front end on the same address copies it into the X-CSRF-Token header.
    res.cookie(csrf, signedIn.csrfToken, { ...this.options(signedIn.expiresAt), httpOnly: false });
  }

  clear(res: Response): void {
    for (const name of Object.values(this.names)) res.clearCookie(name, this.options());
  }

  /** The access token of this request, or null when it has none. */
  read(req: Request): Credentials | null {
    const header = /^Bearer (\S+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const cookie = this.cookie(req, 'access');
    if (header && cookie) {
      throw badRequest('TWO_LOGINS', 'Send either the login cookies or an Authorization header, not both');
    }
    if (header) return { from: 'header', accessToken: header };
    return cookie ? { from: 'cookie', accessToken: cookie } : null;
  }

  refreshToken(req: Request): string | undefined {
    return this.cookie(req, 'refresh');
  }

  csrfToken(sessionId: string): string {
    return this.tokens.csrfToken(sessionId);
  }

  /** Double submit: the token must arrive in a cookie and in a header, and belong to this session. */
  checkCsrf(req: Request, sessionId: string): void {
    if (SAFE_METHODS.has(req.method)) return;
    const expected = this.csrfToken(sessionId);
    const sent = [req.get('x-csrf-token'), this.cookie(req, 'csrf')];
    const genuine = sent.every((token) => safeEqual(token ?? '', expected));
    // Browsers don't attach our cookies to requests from other sites. If one arrives anyway, refuse it.
    if (genuine && req.get('sec-fetch-site') !== 'cross-site') return;
    throw forbidden('CSRF_TOKEN_INVALID', 'Reload the page and try again');
  }

  private cookie(req: Request, name: keyof typeof this.names): string | undefined {
    const value = (req.cookies as Record<string, unknown> | undefined)?.[this.names[name]];
    return typeof value === 'string' && value !== '' ? value : undefined;
  }

  private options(expires?: Date): CookieOptions {
    // "lax" instead of "strict": a page opened from a link in an email must still find its login.
    return { httpOnly: true, secure: this.secure, sameSite: 'lax', path: '/', ...(expires ? { expires } : {}) };
  }
}
