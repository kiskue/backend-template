import { randomBytes } from 'node:crypto';
import { generateSecret, generateURI, verifySync } from 'otplib';
import type { DataSource, EntityManager } from 'typeorm';
import type { AppConfig } from '../../platform/config/config.js';
import { deriveKey, hmacHex } from '../../platform/crypto.js';
import { inTransaction, lockById, onCommit } from '../../platform/db/transaction.js';
import { badRequest, conflict } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import type { RateLimiter } from '../../platform/security/rate-limiter.js';
import type { AuditService } from '../audit/audit.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type { MfaChange } from '../notifications/templates.js';
import { User } from '../users/user.entity.js';
import { CODES, CODES_PER_DAY, CODES_PER_WEEK } from './limits.js';
import { RecoveryCode } from './one-time.entity.js';
import type { PasswordConfirmation } from './password-confirmation.js';
import type { SessionsService } from './sessions.service.js';

const RECOVERY_CODES = 10;
const PERIOD_SECONDS = 30;
/** Without letters and digits that look alike on paper. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

type Caller = Pick<AuthContext, 'userId' | 'sessionId'>;

export interface MfaServiceParts {
  config: AppConfig;
  db: DataSource;
  limiter: RateLimiter;
  audit: AuditService;
  sessions: SessionsService;
  passwords: PasswordConfirmation;
  notifications: NotificationsService;
}

/** Two-step sign-in with an authenticator app (TOTP, RFC 6238), and recovery codes for a lost phone. */
export class MfaService {
  private readonly recoveryKey: Buffer;

  constructor(private readonly parts: MfaServiceParts) {
    this.recoveryKey = deriveKey(parts.config.secrets.app, 'recovery-code');
  }

  /** Step 1: gives the secret for the app. Nothing changes for the user until `turnOn`. */
  async setUp(caller: Caller, password: string): Promise<{ secret: string; uri: string }> {
    const { db, passwords, sessions, config } = this.parts;
    await passwords.confirm(caller.userId, password);
    const secret = generateSecret();
    const email = await inTransaction(db, async (tx) => {
      const user = await sessions.lockCaller(tx, caller);
      if (user.mfaEnabledAt) throw alreadyOn();
      await tx.save(Object.assign(user, { mfaSecret: secret, mfaLastStep: null }));
      return user.email;
    });
    const { title, env } = config.app;
    const issuer = env === 'production' ? title : `${title} (${env})`;
    return { secret, uri: generateURI({ issuer, label: email, secret }) };
  }

  /**
   * Step 2: the first correct code turns it on. Every other session ends, because those were opened
   * without a code. Returns the recovery codes, which can't be shown again.
   */
  async turnOn(caller: Caller, code: string): Promise<string[]> {
    const { db, sessions } = this.parts;
    await this.countAttempt(caller.userId);
    const codes = await inTransaction(db, async (tx) => {
      const user = await sessions.lockCaller(tx, caller);
      if (user.mfaEnabledAt) throw alreadyOn();
      if (!user.mfaSecret) throw conflict('MFA_NOT_SET_UP', 'Start the setup first');
      if (!(await this.acceptAppCode(tx, user, code))) return null;
      await tx.save(Object.assign(user, { mfaEnabledAt: new Date() }));
      await sessions.passedMfa(tx, caller.sessionId);
      const signedOut = await sessions.endAll(tx, user.id, 'mfa-changed', caller.sessionId);
      await this.announce(tx, user, 'mfa.enabled', 'turned on', signedOut);
      return this.replaceRecoveryCodes(tx, user.id);
    });
    if (!codes) return this.refuse(caller.userId);
    await this.accepted(caller.userId);
    return codes;
  }

  /** Accepts a code from the app or a recovery code, each of which works once. Throws when it is wrong. */
  async verify(userId: string, code: string): Promise<void> {
    await this.countAttempt(userId);
    const accepted = await inTransaction(this.parts.db, async (tx) => {
      const user = await lockById(tx, User, userId);
      if (!user?.mfaEnabledAt) throw conflict('MFA_NOT_SET_UP', 'Set up two-step sign-in first');
      return (await this.acceptAppCode(tx, user, code)) || (await this.acceptRecoveryCode(tx, user, code));
    });
    if (!accepted) await this.refuse(userId);
    await this.accepted(userId);
  }

  /** For actions that need a code from the last 5 minutes. */
  async checkAgain(caller: Caller, code: string): Promise<void> {
    await this.verify(caller.userId, code);
    await this.parts.sessions.passedMfa(this.parts.db.manager, caller.sessionId);
  }

  async newRecoveryCodes(caller: Caller, code: string): Promise<string[]> {
    await this.verify(caller.userId, code);
    return inTransaction(this.parts.db, async (tx) => {
      const user = await this.parts.sessions.lockCaller(tx, caller);
      await this.announce(tx, user, 'mfa.recovery-codes-replaced', 'given new recovery codes');
      return this.replaceRecoveryCodes(tx, user.id);
    });
  }

  async turnOff(caller: Caller, password: string, code: string): Promise<void> {
    await this.parts.passwords.confirm(caller.userId, password);
    await this.verify(caller.userId, code);
    await inTransaction(this.parts.db, async (tx) => {
      await this.remove(tx, await this.parts.sessions.lockCaller(tx, caller), 'turned off');
    });
  }

  /**
   * Also used by an admin who helps someone that lost both the phone and the codes. `signedOut` are the sessions that
   * the admin ended with it, see `notifications.warn`.
   */
  async remove(tx: EntityManager, user: User, change: MfaChange, signedOut: string[] = []): Promise<void> {
    await tx.save(Object.assign(user, { mfaSecret: null, mfaEnabledAt: null, mfaLastStep: null }));
    await tx.delete(RecoveryCode, { userId: user.id });
    await this.announce(tx, user, 'mfa.disabled', change, signedOut);
    // Earlier wrong codes say nothing about the next secret.
    onCommit(tx, () => void this.parts.limiter.reset(CODES_PER_WEEK, user.id));
  }

  recoveryCodesLeft(userId: string): Promise<number> {
    return this.parts.db.getRepository(RecoveryCode).countBy({ userId });
  }

  /** After a new password. What was counted for the week stays. */
  async forgetAttempts(userId: string): Promise<void> {
    await this.parts.limiter.reset(CODES, userId);
    await this.parts.limiter.reset(CODES_PER_DAY, userId);
  }

  private async accepted(userId: string): Promise<void> {
    await this.forgetAttempts(userId);
    await this.parts.limiter.refund(CODES_PER_WEEK, userId);
  }

  private async acceptAppCode(tx: EntityManager, user: User, code: string): Promise<boolean> {
    const token = clean(code);
    if (!/^\d{6}$/.test(token) || !user.mfaSecret) return false;
    // One period earlier or later is fine, because phone clocks are not exact.
    const result = verifySync({ secret: user.mfaSecret, token, epochTolerance: PERIOD_SECONDS });
    if (!result.valid || !('timeStep' in result) || result.timeStep <= (user.mfaLastStep ?? 0)) return false;
    await tx.save(Object.assign(user, { mfaLastStep: result.timeStep }));
    return true;
  }

  private async acceptRecoveryCode(tx: EntityManager, user: User, code: string): Promise<boolean> {
    const { audit, notifications } = this.parts;
    const { affected } = await tx.delete(RecoveryCode, { userId: user.id, codeHash: this.hash(user.id, code) });
    if (!affected) return false;
    await audit.record({ action: 'mfa.recovery-code-used', entity: 'users', entityId: user.id }, tx);
    await notifications.warn(tx, user, 'mfa-changed', { change: 'used with a recovery code' });
    return true;
  }

  private async replaceRecoveryCodes(tx: EntityManager, userId: string): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
    await tx.delete(RecoveryCode, { userId });
    await tx.save(
      codes.map((code) => Object.assign(new RecoveryCode(), { userId, codeHash: this.hash(userId, code) })),
    );
    return codes;
  }

  /** With a key that is not in the database, so a copy of the database is not enough to guess them. */
  private hash(userId: string, code: string): string {
    return hmacHex(this.recoveryKey, `${userId}|${clean(code)}`);
  }

  private async announce(
    tx: EntityManager,
    user: User,
    action: 'mfa.enabled' | 'mfa.disabled' | 'mfa.recovery-codes-replaced',
    change: MfaChange,
    signedOut: string[] = [],
  ): Promise<void> {
    const { audit, notifications } = this.parts;
    await audit.record({ action, entity: 'users', entityId: user.id }, tx);
    await notifications.warn(tx, user, 'mfa-changed', { change }, signedOut);
  }

  private async countAttempt(userId: string): Promise<void> {
    const warn = () => this.warnOwner(userId);
    for (const limit of [CODES, CODES_PER_DAY, CODES_PER_WEEK]) await this.parts.limiter.consume(limit, userId, warn);
  }

  /** Whoever gets this far knows the password, so the owner should hear about it. */
  private async warnOwner(userId: string): Promise<void> {
    const { db, audit, notifications } = this.parts;
    await inTransaction(db, async (tx) => {
      const user = await tx.findOneByOrFail(User, { id: userId });
      await audit.record({ action: 'login.blocked', entity: 'users', entityId: userId, details: { limit: 'mfa' } }, tx);
      await notifications.warn(tx, user, 'wrong-codes', {});
    });
  }

  private async refuse(userId: string): Promise<never> {
    await this.parts.audit.record({ action: 'mfa.failed', entity: 'users', entityId: userId });
    throw badRequest('CODE_NOT_VALID', 'This code is not right. Use the newest one from your app');
  }
}

const alreadyOn = () => conflict('MFA_ALREADY_ON', 'Two-step sign-in is already on');

/** People type codes with spaces, dashes and capitals. */
const clean = (code: string) => code.replace(/[\s-]/g, '').toLowerCase();

/** 16 characters, about 79 random bits, such as `k7mp-2xqd-9wha-t4vn`. */
function newRecoveryCode(): string {
  let code = '';
  while (code.length < 16) {
    for (const byte of randomBytes(32)) {
      // Skips the few values that would make some letters more likely than others.
      if (byte < 248 && code.length < 16) code += ALPHABET.charAt(byte % ALPHABET.length);
    }
  }
  return code.replace(/(.{4})(?=.)/g, '$1-');
}
