import type { DataSource } from 'typeorm';
import type { AppConfig } from '../../platform/config/config.js';
import { setActor } from '../../platform/context.js';
import { deriveKey, hmac, safeEqual } from '../../platform/crypto.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { unauthenticated } from '../../platform/errors.js';
import type { Limit } from '../../platform/security/rate-limiter.js';
import type { AuditService } from '../audit/audit.service.js';
import { mask } from '../audit/audit-values.js';
import type { AlertService } from '../notifications/alert.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { User } from '../users/user.entity.js';
import { ACCOUNT } from './limits.js';
import type { LoginAttempts } from './login-attempts.js';
import type { MfaService } from './mfa.service.js';
import { hashPassword, pretendToVerify, verifyPassword } from './passwords.js';
import { type Client, Session } from './session.entity.js';
import type { SessionsService, SignedIn } from './sessions.service.js';

const CHALLENGE_MS = 5 * 60_000;

/** What somebody signs in with. */
export interface Device {
  client: Client;
  /** Such as "Chrome on Windows". */
  device: string;
}

/** `challenge` proves that the password was right. The person still has to enter a code. */
export type LoginResult = { signedIn: SignedIn } | { challenge: string };

export interface LoginServiceParts {
  config: AppConfig;
  db: DataSource;
  attempts: LoginAttempts;
  sessions: SessionsService;
  mfa: MfaService;
  audit: AuditService;
  alerts: AlertService;
  notifications: NotificationsService;
}

const loginFailed = () =>
  unauthenticated('LOGIN_FAILED', 'The email or password is not correct, or the account is not active');

export class LoginService {
  private readonly challengeKey: Buffer;

  constructor(private readonly parts: LoginServiceParts) {
    this.challengeKey = deriveKey(parts.config.secrets.app, 'login-challenge');
  }

  /** The answer, and the time it takes, are the same for a wrong password and an unknown email. */
  async login(email: string, password: string, device: Device): Promise<LoginResult> {
    const { db, attempts, audit } = this.parts;
    const user = await db.getRepository(User).findOneBy({ email });
    await attempts.count(email, (limit) => this.blocked(limit, email, user));
    const hash = user?.status === 'active' ? user.passwordHash : null;
    const check = hash ? await verifyPassword(password, hash) : await pretendToVerify(password);
    if (!user || !check.ok) {
      const noPassword = user?.status === 'active' ? 'no password chosen yet' : `account is ${user?.status}`;
      const reason = !user ? 'unknown email' : hash ? 'wrong password' : noPassword;
      await audit.record({ action: 'login.failed', ...about(user), details: { email: mask(email), reason } });
      throw loginFailed();
    }
    await attempts.succeeded(email);
    if (check.needsRehash) await this.strengthenHash(user, password);
    if (user.mfaEnabledAt) return { challenge: this.challengeFor(user) };
    return { signedIn: await this.open(user, device, null) };
  }

  /** The second step, for people with two-step sign-in. */
  async finishLogin(challenge: string, code: string, device: Device): Promise<SignedIn> {
    const [userId = '', expires = ''] = challenge.split('.');
    const user = await this.parts.db.getRepository(User).findOneBy({ id: userId, status: 'active' });
    const genuine = user !== null && safeEqual(challenge, this.challengeFor(user, Number(expires)));
    if (!genuine || !user.mfaEnabledAt || Number(expires) < Date.now()) {
      throw unauthenticated('LOGIN_EXPIRED', 'This took too long. Please sign in again');
    }
    setActor({ type: 'user', id: user.id });
    await this.parts.mfa.verify(user.id, code);
    return this.open(user, device, new Date());
  }

  /**
   * Starts a session for someone whose identity was just checked. `checked` is the record as it was then. With
   * another password since that moment, the check no longer counts: the owner may be shutting out a thief.
   */
  open(checked: User, { client, device }: Device, mfaAt: Date | null): Promise<SignedIn> {
    const { db, sessions, audit, notifications } = this.parts;
    const { id: userId, passwordHash } = checked;
    setActor({ type: 'user', id: userId });
    return inTransaction(db, async (tx) => {
      const user = await lockById(tx, User, userId);
      if (user?.status !== 'active' || user.passwordHash !== passwordHash) throw loginFailed();
      const familiar = await tx.existsBy(Session, { userId, device });
      const signedIn = await sessions.start(tx, user, { client, device, mfaAt });
      const details = { client, device, mfa: mfaAt !== null };
      await audit.record({ action: 'login.success', ...about(user), details }, tx);
      if (user.lastLoginAt && !familiar) await notifications.warn(tx, user, 'new-device', { device });
      await tx.save(Object.assign(user, { lastLoginAt: new Date() }));
      return signedIn;
    });
  }

  /** The password's hash is part of the proof, so choosing a new password cancels it. */
  private challengeFor(user: User, expires = Date.now() + CHALLENGE_MS): string {
    const proof = hmac(this.challengeKey, `${user.id}|${expires}|${user.passwordHash}`).toString('base64url');
    return `${user.id}.${expires}.${proof}`;
  }

  /** Only possible at sign-in, the one moment when the password itself is known. */
  private async strengthenHash(user: User, password: string): Promise<void> {
    const passwordHash = await hashPassword(password);
    setActor({ type: 'user', id: user.id });
    const saved = await inTransaction(this.parts.db, async (tx) => {
      const current = await lockById(tx, User, user.id);
      if (current?.passwordHash !== user.passwordHash) return current?.passwordHash ?? null;
      await tx.save(Object.assign(current, { passwordHash }));
      return passwordHash;
    });
    // Usually the new one. Otherwise another sign-in was faster, or the password was changed just now.
    user.passwordHash = saved !== null && (await verifyPassword(password, saved)).ok ? saved : null;
  }

  private async blocked(limit: Limit, email: string, user: User | null): Promise<void> {
    const details = { email: mask(email), limit: limit.name };
    await this.parts.audit.record({ action: 'login.blocked', ...about(user), details });
    // Wrong passwords for one account from many addresses: somebody is after this person.
    if (limit === ACCOUNT)
      void this.parts.alerts.raise('login.attack', 'Many wrong passwords for one account', details);
  }
}

const about = (user: User | null) => ({ entity: 'users', ...(user ? { entityId: user.id } : {}) });
