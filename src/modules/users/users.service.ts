import { type DataSource, type EntityManager, In, LessThan, MoreThan } from 'typeorm';
import { isAscii, startsWith } from '../../platform/db/search.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { conflict, forbidden, notFound } from '../../platform/errors.js';
import { IdempotencyKey } from '../../platform/http/idempotency-key.entity.js';
import type { AuthContext } from '../../platform/http/route.js';
import type { AccountService } from '../auth/account.service.js';
import type { OneTimeLinks } from '../auth/links.js';
import type { MfaService } from '../auth/mfa.service.js';
import { OneTimeLink, RecoveryCode } from '../auth/one-time.entity.js';
import { Session } from '../auth/session.entity.js';
import type { SessionsService } from '../auth/sessions.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { UserRole } from '../roles/role.entity.js';
import { ADMIN, BASIC, type RolesService } from '../roles/roles.service.js';
import type { PersonalData } from './personal-data.js';
import { newUser, User, type UserStatus } from './user.entity.js';

export interface UsersServiceParts {
  db: DataSource;
  roles: RolesService;
  accounts: AccountService;
  sessions: SessionsService;
  mfa: MfaService;
  links: OneTimeLinks;
  notifications: NotificationsService;
  personalData: PersonalData;
}

export type UserDetails = Pick<User, keyof User> & { roles: { id: string; name: string }[] };

type Caller = Pick<AuthContext, 'userId' | 'permissions'>;
type Owner = Pick<AuthContext, 'userId' | 'sessionId'>;

/** Much longer than a request or a job takes. */
const LEFTOVER_DAYS = 3;

export class UsersService {
  constructor(private readonly parts: UsersServiceParts) {}

  /** Newest first. Returns one more than `limit` when there are more. */
  async list(filter: { search?: string; status?: UserStatus; before?: string; limit: number }): Promise<UserDetails[]> {
    const { search, status, before, limit } = filter;
    const common = { ...(status ? { status } : {}), ...(before ? { id: LessThan(before) } : {}) };
    const users = await this.parts.db.getRepository(User).find({
      where:
        search === undefined
          ? common
          : [
              { ...common, name: startsWith(search) },
              ...(isAscii(search) ? [{ ...common, email: startsWith(search.toLowerCase()) }] : []),
            ],
      order: { id: 'DESC' },
      take: limit + 1,
    });
    return this.withRoles(users);
  }

  async get(id: string): Promise<UserDetails> {
    const user = await this.parts.db.getRepository(User).findOneBy({ id });
    if (!user) throw notFound('User');
    const [details] = await this.withRoles([user]);
    return details as UserDetails;
  }

  async rename(id: string, name: string): Promise<void> {
    await inTransaction(this.parts.db, async (tx) => {
      const user = await lockById(tx, User, id);
      if (!user || user.status === 'erased') throw notFound('User');
      await tx.save(Object.assign(user, { name }));
    });
  }

  /** Creates the account and sends a link to choose a password. */
  async invite(email: string, name: string): Promise<string> {
    const { db, roles, accounts } = this.parts;
    return inTransaction(db, async (tx) => {
      if (await tx.existsBy(User, { email })) throw conflict('EMAIL_IN_USE', 'This email already has an account');
      const user = await tx.save(newUser({ email, name }));
      await roles.add(tx, user.id, BASIC);
      await accounts.invite(tx, user);
      return user.id;
    });
  }

  /**
   * Returns a link to choose a password. Only for the command line: whoever can run that on the server
   * already controls everything.
   */
  async makeAdmin(email: string, name: string): Promise<string> {
    const { db, roles, sessions, mfa, links, notifications } = this.parts;
    return inTransaction(db, async (tx) => {
      const found = await tx.findOne(User, { where: { email }, lock: { mode: 'pessimistic_write' } });
      const user = found ?? (await tx.save(newUser({ email, name })));
      if (!found) await roles.add(tx, user.id, BASIC);
      await roles.add(tx, user.id, ADMIN);
      if (found) {
        // Without the second step, an old password that somebody else knows would be enough to get in.
        await tx.save(Object.assign(user, { status: 'active', passwordHash: null }));
        const signedOut = await sessions.endAll(tx, user.id, 'ended-by-admin');
        if (user.mfaEnabledAt) await mfa.remove(tx, user, 'turned off by an admin', signedOut);
      }
      const purpose = found ? 'reset-password' : 'invitation';
      return notifications.link(purpose, await links.create(tx, purpose, email));
    });
  }

  async inviteAgain(id: string): Promise<void> {
    const { db, accounts } = this.parts;
    await inTransaction(db, async (tx) => {
      const user = await lockById(tx, User, id);
      if (!user) throw notFound('User');
      if (user.status !== 'invited') throw conflict('NOT_INVITED', 'This person already has an account, or lost it');
      await accounts.invite(tx, user);
    });
  }

  /**
   * Somebody who is disabled is signed out everywhere at once. The old password doesn't come back with the
   * account, because a thief may know it. The owner gets a link to choose a new one.
   */
  async update(caller: Caller, id: string, changes: { name?: string; disabled?: boolean }): Promise<void> {
    const { roles, sessions, accounts } = this.parts;
    const { name, disabled } = changes;
    await this.manage(caller, id, async (tx, user) => {
      if (name !== undefined) user.name = name;
      if (disabled === true && user.status !== 'disabled') {
        await roles.keepOneAdmin(tx, id);
        await sessions.endAll(tx, id, 'ended-by-admin');
        user.status = 'disabled';
      }
      if (disabled === false && user.status === 'disabled') {
        Object.assign(user, { status: 'active', passwordHash: null });
        await accounts.sendPasswordLink(tx, user, 'account-enabled');
      }
      await tx.save(user);
    });
  }

  async signOutEverywhere(caller: Caller, id: string): Promise<void> {
    await this.manage(caller, id, async (tx) => {
      await this.parts.sessions.endAll(tx, id, 'ended-by-admin');
    });
  }

  /** For someone who lost both the phone and the recovery codes. Make sure it is really them. */
  async removeMfa(caller: Caller, id: string): Promise<void> {
    await this.manage(caller, id, async (tx, user) => {
      if (!user.mfaEnabledAt) throw conflict('MFA_NOT_SET_UP', 'This person does not use two-step sign-in');
      const signedOut = await this.parts.sessions.endAll(tx, id, 'mfa-changed');
      await this.parts.mfa.remove(tx, user, 'turned off by an admin', signedOut);
    });
  }

  async erase(caller: Caller, id: string): Promise<void> {
    await this.manage(caller, id, (tx, user) => this.eraseData(tx, user));
  }

  async eraseOwn(owner: Owner): Promise<void> {
    const { db, sessions } = this.parts;
    await inTransaction(db, async (tx) => this.eraseData(tx, await sessions.lockCaller(tx, owner)));
  }

  /**
   * Removes everything that says who this was. The empty record stays, because orders, payments and
   * the audit trail still point to it.
   */
  private async eraseData(tx: EntityManager, user: User): Promise<void> {
    const { roles, sessions, personalData } = this.parts;
    await roles.keepOneAdmin(tx, user.id);
    await personalData.erase(tx, user.id);
    await sessions.endAll(tx, user.id, 'account-closed');
    await tx.delete(Session, { userId: user.id });
    await tx.delete(RecoveryCode, { userId: user.id });
    await tx.delete(OneTimeLink, { email: user.email });
    // Their saved answers can contain personal data.
    await tx.delete(IdempotencyKey, { userId: user.id });
    await tx.remove(await tx.findBy(UserRole, { userId: user.id }));
    const nobody = newUser({ email: `${user.id}@erased.invalid`, name: 'Erased account', status: 'erased' });
    await tx.save(Object.assign(user, nobody, { id: user.id }));
  }

  /** Removes what was still being saved while somebody's account was erased, such as an upload. Every night. */
  async eraseLeftovers(now = new Date()): Promise<number> {
    const { db, personalData } = this.parts;
    const since = new Date(now.getTime() - LEFTOVER_DAYS * 86_400_000);
    const erased = await db.getRepository(User).findBy({ status: 'erased', updatedAt: MoreThan(since) });
    for (const { id } of erased) await inTransaction(db, (tx) => personalData.erase(tx, id));
    return erased.length;
  }

  /** For changes to somebody else's account. */
  private async manage(
    caller: Caller,
    id: string,
    work: (tx: EntityManager, user: User) => Promise<void>,
  ): Promise<void> {
    if (id === caller.userId) throw forbidden('OWN_ACCOUNT', 'Ask someone else to do this for your own account');
    await inTransaction(this.parts.db, async (tx) => {
      const user = await lockById(tx, User, id);
      if (!user || user.status === 'erased') throw notFound('User');
      await this.parts.roles.assertCanManage(tx, caller, id);
      await work(tx, user);
    });
  }

  private async withRoles(users: User[]): Promise<UserDetails[]> {
    const links = await this.parts.db.getRepository(UserRole).find({
      where: { userId: In(users.map((user) => user.id)) },
      relations: { role: true },
    });
    return users.map((user) => ({
      ...user,
      roles: links
        .filter((link) => link.userId === user.id)
        .flatMap(({ role }) => (role ? { id: role.id, name: role.name } : [])),
    }));
  }
}
