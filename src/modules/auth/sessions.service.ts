import { randomBytes } from 'node:crypto';
import { type DataSource, type EntityManager, type FindOperator, In, IsNull, LessThan, MoreThan, Not } from 'typeorm';
import type { AppConfig } from '../../platform/config/config.js';
import { getContext, setActor } from '../../platform/context.js';
import { sha256Hex } from '../../platform/crypto.js';
import { inTransaction, lockById, onCommit } from '../../platform/db/transaction.js';
import { AppError, notFound, unauthenticated } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import type { AuditService } from '../audit/audit.service.js';
import { ALL_PERMISSIONS, needsMfa } from '../roles/permissions.js';
import { ADMIN } from '../roles/roles.service.js';
import { Role, RolePermission, UserRole } from '../roles/role.entity.js';
import { User } from '../users/user.entity.js';
import { type Client, type EndReason, Session } from './session.entity.js';
import type { TokenService } from './tokens.js';

const DAY_MS = 86_400_000;
/** Plenty for all devices of one person. After that, the one that was used longest ago is signed out. */
const MAX_OPEN = 50;
/** An app that lost the answer to a refresh may ask once more with the old token. */
const REPEAT_MS = 10_000;

export interface SignedIn {
  userId: string;
  sessionId: string;
  client: Client;
  accessToken: string;
  accessExpiresAt: Date;
  refreshToken: string;
  csrfToken: string;
  /** When the person has to sign in again. */
  expiresAt: Date;
}

export interface SessionsServiceParts {
  config: AppConfig;
  db: DataSource;
  tokens: TokenService;
  audit: AuditService;
  /** Called after sessions ended, to close their sockets. */
  onEnded?: (sessionIds: string[]) => void;
  /** Called when a stolen refresh token seems to be in use. */
  onReuse?: (details: { userId: string; sessionId: string }) => void;
}

export class SessionsService {
  constructor(private readonly parts: SessionsServiceParts) {}

  /** `user` must be locked, so that two sign-ins at once can't both be the last one that fits. */
  async start(
    tx: EntityManager,
    user: User,
    { client, device, mfaAt }: { client: Client; device: string; mfaAt: Date | null },
  ): Promise<SignedIn> {
    const now = new Date();
    const tooMany = await tx.find(Session, {
      where: { userId: user.id, endedAt: IsNull() },
      order: { rotatedAt: 'DESC' },
      select: { id: true },
      skip: MAX_OPEN - 1,
      take: 100,
    });
    if (tooMany.length > 0) await this.end(tx, { id: In(tooMany.map((session) => session.id)) }, 'too-many');
    const session = await tx.save(
      Object.assign(new Session(), {
        userId: user.id,
        client,
        device,
        ip: getContext().ip ?? null,
        rotation: 0,
        salt: randomBytes(16).toString('hex'),
        rotatedAt: now,
        retryKeyHash: null,
        expiresAt: new Date(now.getTime() + this.parts.config.auth.sessionDays * DAY_MS),
        mfaAt,
        endedAt: null,
        endReason: null,
      }),
    );
    return this.tokensFor(session);
  }

  /**
   * Exchanges a refresh token for new tokens. Each one works once. When an old one comes back, two
   * devices have the same token and one of them may be a thief, so the session ends for both.
   * `client` says how the token arrived. A web token is only accepted from its cookie.
   *
   * On mobile data an answer can get lost for longer than `REPEAT_MS`. An app that sent a `retryKey` gets
   * the same answer again with the same key, however much later. A thief has the token but not the key.
   */
  async refresh(presented: string, client: Client, retryKey?: string): Promise<SignedIn> {
    const { db, tokens, audit, onReuse } = this.parts;
    const token = tokens.parseRefreshToken(presented);
    if (!token) throw sessionEnded();
    const retryKeyHash = retryKey === undefined ? null : sha256Hex(retryKey);
    const result = await inTransaction(db, async (tx) => {
      const session = await lockById(tx, Session, token.sessionId);
      if (session?.client !== client || !tokens.isGenuine(token, session)) return null;
      setActor({ type: 'user', id: session.userId }, session.id);
      const now = Date.now();
      const usable = !session.endedAt && session.expiresAt.getTime() > now;
      if (!usable || !(await tx.existsBy(User, { id: session.userId, status: 'active' }))) return null;
      if (token.rotation === session.rotation) {
        const changes = {
          rotation: session.rotation + 1,
          rotatedAt: new Date(now),
          ip: getContext().ip ?? null,
          retryKeyHash,
        };
        await tx.update(Session, session.id, changes);
        return this.tokensFor(Object.assign(session, changes));
      }
      const isPrevious = token.rotation === session.rotation - 1;
      const isRecent = now - session.rotatedAt.getTime() <= REPEAT_MS;
      const hasKey = retryKeyHash !== null && retryKeyHash === session.retryKeyHash;
      if (isPrevious && (isRecent || hasKey)) return this.tokensFor(session);
      await this.end(tx, { id: session.id }, 'token-reused');
      await audit.record({ action: 'session.reused-token', entity: 'users', entityId: session.userId }, tx);
      onCommit(tx, () => onReuse?.({ userId: session.userId, sessionId: session.id }));
      return null;
    });
    if (!result) throw sessionEnded();
    return result;
  }

  private tokensFor(session: Session): SignedIn {
    const { tokens } = this.parts;
    const { token, expiresAt } = tokens.accessToken(session.userId, session.id);
    return {
      userId: session.userId,
      sessionId: session.id,
      client: session.client,
      accessToken: token,
      accessExpiresAt: expiresAt,
      refreshToken: tokens.refreshToken(session),
      csrfToken: tokens.csrfToken(session.id),
      expiresAt: session.expiresAt,
    };
  }

  /**
   * What the owner of a session may do right now, read from the database on every request. So signing
   * out, disabling a user or changing a role takes effect at once.
   */
  async load(sessionId: string): Promise<Omit<AuthContext, 'tokenExpiresAt'> | null> {
    const rows = await this.parts.db
      .createQueryBuilder()
      .select('session.userId', 'userId')
      .addSelect('session.client', 'client')
      .addSelect('session.mfaAt', 'mfaAt')
      .addSelect('user.mfaEnabledAt', 'mfaEnabledAt')
      .addSelect('role.name', 'role')
      .addSelect('role.requiresMfa', 'requiresMfa')
      .addSelect('granted.permission', 'permission')
      .from(Session, 'session')
      .innerJoin(User, 'user', "user.id = session.userId AND user.status = 'active'")
      .leftJoin(UserRole, 'link', 'link.userId = user.id')
      .leftJoin(Role, 'role', 'role.id = link.roleId')
      .leftJoin(RolePermission, 'granted', 'granted.roleId = role.id')
      .where('session.id = :sessionId AND session.endedAt IS NULL AND session.expiresAt > :now')
      .setParameters({ sessionId, now: new Date() })
      .getRawMany<{
        userId: string;
        client: Client;
        mfaAt: Date | null;
        mfaEnabledAt: Date | null;
        role: string | null;
        requiresMfa: number | null;
        permission: string | null;
      }>();
    const [first] = rows;
    if (!first) return null;
    // Opened with only the password, before two-step sign-in was turned on somewhere else.
    if (first.mfaEnabledAt && !first.mfaAt) return null;
    const isAdmin = rows.some((row) => row.role === ADMIN);
    const permissions = isAdmin ? ALL_PERMISSIONS : rows.flatMap((row) => row.permission ?? []);
    const mfaNeeded =
      this.parts.config.auth.mfaRequired === 'all' ||
      rows.some((row) => Boolean(row.requiresMfa)) ||
      permissions.some(needsMfa);
    const mfaSetupNeeded = mfaNeeded && !first.mfaEnabledAt;
    return {
      userId: first.userId,
      sessionId,
      client: first.client,
      permissions: new Set(mfaSetupNeeded ? [] : permissions),
      mfaAt: first.mfaAt,
      mfaSetupNeeded,
    };
  }

  /** Open sessions, newest first. */
  list(userId: string): Promise<Session[]> {
    return this.parts.db.getRepository(Session).find({
      where: { userId, endedAt: IsNull(), expiresAt: MoreThan(new Date()) },
      order: { rotatedAt: 'DESC' },
    });
  }

  /**
   * For changes that somebody makes to their own account. Locks the account and looks at the session again,
   * because the owner may have signed out a thief a moment ago.
   */
  async lockCaller(tx: EntityManager, { userId, sessionId }: Pick<AuthContext, 'userId' | 'sessionId'>): Promise<User> {
    const user = await lockById(tx, User, userId);
    const open = await tx.existsBy(Session, { id: sessionId, endedAt: IsNull() });
    if (user?.status !== 'active' || !open) throw sessionEnded();
    return user;
  }

  /** Remembers that the person just entered a code. */
  async passedMfa(tx: EntityManager, sessionId: string): Promise<void> {
    await tx.update(Session, sessionId, { mfaAt: new Date() });
  }

  /**
   * Signs out with the refresh token, so it also works when the access token is no longer valid. Returns false
   * when the token is not one of ours. One that was signed out before is fine.
   */
  async logOut(presented: string): Promise<boolean> {
    const { db, tokens } = this.parts;
    const token = tokens.parseRefreshToken(presented);
    const session = token && (await db.getRepository(Session).findOneBy({ id: token.sessionId }));
    if (!session || !tokens.isGenuine(token, session)) return false;
    if (session.endedAt) return true;
    setActor({ type: 'user', id: session.userId }, session.id);
    await this.endOwn(session.userId, session.id, 'logout').catch((error: unknown) => {
      // Two tabs signed out at the same moment.
      if (!(error instanceof AppError && error.status === 404)) throw error;
    });
    return true;
  }

  /** Ends one of the user's own sessions. */
  async endOwn(userId: string, sessionId: string, reason: EndReason): Promise<void> {
    await inTransaction(this.parts.db, async (tx) => {
      if ((await this.end(tx, { id: sessionId, userId }, reason)).length === 0) throw notFound('Session');
      await this.parts.audit.record({ action: 'logout', entity: 'users', entityId: userId, details: { reason } }, tx);
    });
  }

  async endOthers(userId: string, sessionId: string): Promise<number> {
    const ended = await inTransaction(this.parts.db, (tx) => this.endAll(tx, userId, 'ended-by-user', sessionId));
    return ended.length;
  }

  /** Ends all sessions of a user, or all except one. Returns the IDs of the sessions that it ended. */
  async endAll(tx: EntityManager, userId: string, reason: EndReason, except?: string): Promise<string[]> {
    const ended = await this.end(tx, { userId, ...(except ? { id: Not(except) } : {}) }, reason);
    const details = { reason, sessions: ended.length };
    await this.parts.audit.record({ action: 'session.ended-all', entity: 'users', entityId: userId, details }, tx);
    return ended;
  }

  private async end(
    tx: EntityManager,
    where: { id?: string | FindOperator<string>; userId?: string },
    reason: EndReason,
  ): Promise<string[]> {
    const open = await tx.find(Session, { where: { ...where, endedAt: IsNull() }, select: { id: true } });
    const ids = open.map((session) => session.id);
    if (ids.length === 0) return [];
    await tx.update(Session, { id: In(ids) }, { endedAt: new Date(), endReason: reason });
    onCommit(tx, () => this.parts.onEnded?.(ids));
    return ids;
  }

  /** Ended sessions stay for a week, because they help to find out what happened with a stolen account. */
  async removeOld(now = new Date()): Promise<number> {
    const sessions = this.parts.db.getRepository(Session);
    const expired = await sessions.delete({ expiresAt: LessThan(now) });
    const ended = await sessions.delete({ endedAt: LessThan(new Date(now.getTime() - 7 * DAY_MS)) });
    return (expired.affected ?? 0) + (ended.affected ?? 0);
  }
}

export const sessionEnded = () => unauthenticated('SESSION_ENDED', 'Your session has ended. Please sign in again');
