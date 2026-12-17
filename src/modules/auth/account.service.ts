import type { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config/config.js';
import { getContext, setActor } from '../../platform/context.js';
import { sha256Hex } from '../../platform/crypto.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { conflict, forbidden, invalidField } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import { defineJob } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import { addressKey, type RateLimiter } from '../../platform/security/rate-limiter.js';
import type { AuditService } from '../audit/audit.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { BASIC, type RolesService } from '../roles/roles.service.js';
import { newUser, User } from '../users/user.entity.js';
import { EMAILS_PER_ADDRESS, EMAILS_PER_RECIPIENT, LINKS_PER_ADDRESS } from './limits.js';
import type { OneTimeLinks } from './links.js';
import type { LoginAttempts } from './login-attempts.js';
import type { Device, LoginService } from './login.service.js';
import type { MfaService } from './mfa.service.js';
import type { LinkPurpose } from './one-time.entity.js';
import { notYourPassword, type PasswordConfirmation } from './password-confirmation.js';
import type { PasswordRules } from './password-rules.js';
import { hashPassword } from './passwords.js';
import type { SessionsService, SignedIn } from './sessions.service.js';

const emailOnly = z.strictObject({ email: z.string() });
export const signUpRequested = defineJob('account.sign-up-requested', emailOnly);
export const resetRequested = defineJob('account.reset-requested', emailOnly);

export interface AccountServiceParts {
  config: AppConfig;
  db: DataSource;
  outbox: Outbox;
  limiter: RateLimiter;
  attempts: LoginAttempts;
  links: OneTimeLinks;
  rules: PasswordRules;
  passwords: PasswordConfirmation;
  login: LoginService;
  mfa: MfaService;
  sessions: SessionsService;
  roles: RolesService;
  audit: AuditService;
  notifications: NotificationsService;
}

/** Sign-up, invitations and passwords. */
export class AccountService {
  constructor(private readonly parts: AccountServiceParts) {}

  /**
   * This and `requestReset` only save a job, whether or not the account exists. The worker looks it up,
   * so neither the answer nor the time it takes shows who has an account.
   */
  async requestSignUp(email: string): Promise<void> {
    if (this.parts.config.auth.signUp !== 'open') {
      throw forbidden('SIGNUP_CLOSED', 'New accounts are by invitation only');
    }
    await this.limitEmails(email);
    await inTransaction(this.parts.db, (tx) => this.parts.outbox.add(tx, signUpRequested, { email }));
  }

  async requestReset(email: string): Promise<void> {
    await this.limitEmails(email);
    await inTransaction(this.parts.db, (tx) => this.parts.outbox.add(tx, resetRequested, { email }));
  }

  /** Runs in the worker. */
  async sendSignUpLink(email: string): Promise<void> {
    const { db, links, notifications } = this.parts;
    await inTransaction(db, async (tx) => {
      const user = await tx.findOneBy(User, { email });
      if (user?.status === 'invited') return this.invite(tx, user);
      if (user?.status === 'active') return this.sendPasswordLink(tx, user, 'account-exists');
      if (user) return;
      const token = await links.create(tx, 'sign-up', email);
      await notifications.email(tx, email, 'verify-email', { link: notifications.link('sign-up', token) });
    });
  }

  /** Runs in the worker. */
  async sendResetLink(email: string): Promise<void> {
    await inTransaction(this.parts.db, async (tx) => {
      const user = await tx.findOneBy(User, { email });
      if (user?.status === 'invited') return this.invite(tx, user);
      if (user?.status === 'active') await this.sendPasswordLink(tx, user, 'reset-password');
    });
  }

  /** Sends a link to choose a new password. The emails only differ in why it was sent. */
  async sendPasswordLink(
    tx: EntityManager,
    { id, email }: User,
    why: 'reset-password' | 'account-exists' | 'account-enabled',
  ): Promise<void> {
    const { links, audit, notifications } = this.parts;
    await audit.record({ action: 'password.link-sent', entity: 'users', entityId: id, details: { why } }, tx);
    const token = await links.create(tx, 'reset-password', email);
    await notifications.email(tx, email, why, { link: notifications.link('reset-password', token) });
  }

  /** The link arrived, so the address is real. Only now the account is created. */
  async completeSignUp(token: string, name: string, password: string, device: Device): Promise<SignedIn> {
    const { db, links, roles, login } = this.parts;
    const email = await this.emailOf('sign-up', token);
    const passwordHash = await this.checkAndHash(password, email, name);
    const user = newUser({ email, name, status: 'active', passwordHash });
    setActor({ type: 'user', id: user.id });
    await inTransaction(db, async (tx) => {
      await links.use(tx, 'sign-up', token);
      await tx.save(user);
      await roles.add(tx, user.id, BASIC);
    });
    return login.open(user, device, null);
  }

  /** Sends a link to choose the first password. */
  async invite(tx: EntityManager, user: User): Promise<void> {
    const { links, audit, notifications } = this.parts;
    await audit.record({ action: 'invitation.sent', entity: 'users', entityId: user.id }, tx);
    const token = await links.create(tx, 'invitation', user.email);
    await notifications.email(tx, user.email, 'invitation', { link: notifications.link('invitation', token) });
  }

  async acceptInvitation(token: string, password: string, device: Device): Promise<SignedIn> {
    const user = await this.setPassword('invitation', token, password);
    return this.parts.login.open(user, device, null);
  }

  /** Ends every session. The person then signs in as usual, with a code if they use one. */
  async resetPassword(token: string, password: string): Promise<void> {
    const user = await this.setPassword('reset-password', token, password);
    // Earlier wrong attempts, their own or somebody else's, no longer matter.
    await this.parts.attempts.forget(user.email);
    await this.parts.mfa.forgetAttempts(user.id);
  }

  private async setPassword(purpose: 'invitation' | 'reset-password', token: string, password: string): Promise<User> {
    const { db, links } = this.parts;
    const email = await this.emailOf(purpose, token);
    const { id, name } = await db.getRepository(User).findOneByOrFail({ email });
    const passwordHash = await this.checkAndHash(password, email, name);
    setActor({ type: 'user', id });
    return inTransaction(db, async (tx) => {
      const user = await lockById(tx, User, id);
      await links.use(tx, purpose, token);
      if (user?.status !== (purpose === 'invitation' ? 'invited' : 'active')) {
        throw conflict('ACCOUNT_CHANGED', 'This link no longer fits your account. Please ask for a new one');
      }
      await tx.save(Object.assign(user, { passwordHash, status: 'active' }));
      if (purpose === 'reset-password') await this.passwordChanged(tx, user, 'link in an email');
      return user;
    });
  }

  /** The session that asks for it stays signed in. All others end. */
  async changePassword(
    caller: Pick<AuthContext, 'userId' | 'sessionId'>,
    current: string,
    password: string,
  ): Promise<void> {
    const checked = await this.parts.passwords.confirm(caller.userId, current, 'currentPassword');
    if (password === current) throw invalidField('password', 'Choose a password that is not the current one');
    const passwordHash = await this.checkAndHash(password, checked.email, checked.name);
    await inTransaction(this.parts.db, async (tx) => {
      const user = await this.parts.sessions.lockCaller(tx, caller);
      // Changed a moment ago, from this same session.
      if (user.passwordHash !== checked.passwordHash) throw notYourPassword('currentPassword');
      await tx.save(Object.assign(user, { passwordHash }));
      await this.passwordChanged(tx, user, 'current password', caller.sessionId);
    });
  }

  private async passwordChanged(tx: EntityManager, user: User, proof: string, keep?: string): Promise<void> {
    const { sessions, links, audit, notifications } = this.parts;
    const signedOut = await sessions.endAll(tx, user.id, 'password-changed', keep);
    // Somebody who could read the emails for a moment may have kept one.
    await links.cancel(tx, 'reset-password', user.email);
    await audit.record({ action: 'password.changed', entity: 'users', entityId: user.id, details: { proof } }, tx);
    await notifications.warn(tx, user, 'password-changed', {}, signedOut);
  }

  private async checkAndHash(password: string, email: string, name: string): Promise<string> {
    const { name: app, title } = this.parts.config.app;
    // What a stranger would try first.
    await this.parts.rules.check(password, [email, name, app, title]);
    return hashPassword(password);
  }

  private async emailOf(purpose: LinkPurpose, token: string): Promise<string> {
    await this.parts.limiter.consume(LINKS_PER_ADDRESS, addressKey(getContext().ip));
    return this.parts.links.emailOf(purpose, token);
  }

  private async limitEmails(email: string): Promise<void> {
    await this.parts.limiter.consume(EMAILS_PER_ADDRESS, addressKey(getContext().ip));
    await this.parts.limiter.consume(EMAILS_PER_RECIPIENT, sha256Hex(email));
  }
}
