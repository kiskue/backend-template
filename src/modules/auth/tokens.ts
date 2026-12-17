import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { deriveKey, hmac, safeEqual } from '../../platform/crypto.js';
import type { AppConfig } from '../../platform/config/config.js';
import type { KeyStore } from './keys.js';
import type { Session } from './session.entity.js';

export const ACCESS_TOKEN_MS = 10 * 60_000;

export interface RefreshToken {
  sessionId: string;
  rotation: number;
  proof: string;
}

type RefreshSource = Pick<Session, 'id' | 'rotation' | 'salt'>;

export class TokenService {
  readonly issuer: string;
  readonly audience: string;
  private readonly refreshKey: Buffer;
  private readonly csrfKey: Buffer;

  constructor(
    config: AppConfig,
    private readonly keys: KeyStore,
  ) {
    this.issuer = config.app.publicUrl;
    this.audience = config.auth.audience;
    this.refreshKey = deriveKey(config.secrets.app, 'refresh-token');
    this.csrfKey = deriveKey(config.secrets.app, 'csrf-token');
  }

  accessToken(userId: string, sessionId: string, now = Date.now()): { token: string; expiresAt: Date } {
    const { id, key } = this.keys.signingKey(now);
    const expiresAt = new Date(now + ACCESS_TOKEN_MS);
    const times = { iat: Math.floor(now / 1000), exp: Math.floor(expiresAt.getTime() / 1000) };
    const token = jwt.sign({ sid: sessionId, ...times }, key, {
      algorithm: 'RS256',
      keyid: id,
      issuer: this.issuer,
      audience: this.audience,
      subject: userId,
      jwtid: randomUUID(),
    });
    return { token, expiresAt };
  }

  /**
   * Made from the session, a secret that is only on the server, and a salt that is only in the database.
   * So it doesn't have to be stored, and a copy of the database alone is not enough to make one.
   */
  refreshToken(session: RefreshSource, rotation = session.rotation): string {
    const proof = hmac(this.refreshKey, `${session.id}|${rotation}|${session.salt}`).toString('base64url');
    return `${session.id}.${rotation}.${proof}`;
  }

  parseRefreshToken(token: string): RefreshToken | null {
    const match = /^([0-9a-f-]{36})\.(\d{1,9})\.([\w-]{43})$/.exec(token);
    return match ? { sessionId: match[1] ?? '', rotation: Number(match[2]), proof: match[3] ?? '' } : null;
  }

  /** True when we made this token, also when it was replaced since. */
  isGenuine(token: RefreshToken, session: RefreshSource): boolean {
    return safeEqual(this.refreshToken(session, token.rotation).split('.')[2] ?? '', token.proof);
  }

  /** The same for the whole session, so several open tabs don't invalidate each other's token. */
  csrfToken(sessionId: string): string {
    return hmac(this.csrfKey, sessionId).toString('base64url');
  }
}
