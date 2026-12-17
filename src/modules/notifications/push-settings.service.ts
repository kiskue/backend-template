import { type DataSource, In } from 'typeorm';
import { sha256Hex } from '../../platform/crypto.js';
import { inTransaction, removeMany } from '../../platform/db/transaction.js';
import { notFound } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import { Session } from '../auth/session.entity.js';
import type { SessionsService } from '../auth/sessions.service.js';
import { OPTIONAL_CATEGORIES, type OptionalCategory } from './define.js';
import { MutedCategory, PushDevice } from './notification.entity.js';

type Caller = Pick<AuthContext, 'userId' | 'sessionId'>;
export type PhoneDetails = Pick<PushDevice, 'pushToken' | 'platform' | 'appVersion' | 'language'>;
export type Choices = Record<OptionalCategory, boolean>;

/** Phones that are forgotten in one transaction. */
const BATCH = 200;

/** Which phones of a person get a push, and what about. `PushService` sends them. */
export class PushSettings {
  constructor(
    private readonly db: DataSource,
    private readonly sessions: SessionsService,
  ) {}

  /**
   * One registration per session, per phone of a person, and per push token. So when somebody else signs in on a
   * phone, the one before gets nothing there any more, even if their sign-out never reached us.
   *
   * The push token is encrypted anew each time, so `updatedAt` changes even when nothing else does. That is how
   * `PushService.check` knows that the app is still on this phone.
   */
  async register(caller: Caller, deviceId: string, details: PhoneDetails): Promise<void> {
    const { userId, sessionId } = caller;
    const tokenHash = sha256Hex(details.pushToken);
    await inTransaction(this.db, async (tx) => {
      await this.sessions.lockCaller(tx, caller);
      const where = [{ userId, deviceId }, { sessionId }, { tokenHash }];
      const found = await tx.find(PushDevice, { where, lock: { mode: 'pessimistic_write' } });
      const phone = found.find((one) => one.userId === userId && one.deviceId === deviceId) ?? new PushDevice();
      await tx.remove(found.filter((one) => one !== phone));
      await tx.save(Object.assign(phone, { userId, sessionId, deviceId, tokenHash, ...details }));
    });
  }

  async remove(userId: string, deviceId: string): Promise<void> {
    const removed = await inTransaction(this.db, (tx) => removeMany(tx, PushDevice, { userId, deviceId }));
    if (removed === 0) throw notFound('Phone');
  }

  async choices(userId: string): Promise<Choices> {
    const muted = await this.db.getRepository(MutedCategory).findBy({ userId });
    const isOn = (category: OptionalCategory) => !muted.some((one) => one.category === category);
    return Object.fromEntries(OPTIONAL_CATEGORIES.map((category) => [category, isOn(category)])) as Choices;
  }

  /** What is left out stays as it is, so an app from before a new category keeps working. */
  async choose(caller: Caller, changes: { [Name in OptionalCategory]?: boolean | undefined }): Promise<void> {
    const { userId } = caller;
    await inTransaction(this.db, async (tx) => {
      await this.sessions.lockCaller(tx, caller);
      const muted = await tx.findBy(MutedCategory, { userId });
      for (const category of OPTIONAL_CATEGORIES) {
        const off = muted.find((one) => one.category === category);
        if (changes[category] === false && !off) {
          await tx.save(Object.assign(new MutedCategory(), { userId, category }));
        }
        if (changes[category] === true && off) await tx.remove(off);
      }
    });
  }

  /** Forgets the phones of sessions that ended. They get nothing since that moment, see `PushService`. */
  async removeOld(now = new Date()): Promise<number> {
    const open = 'session.id = phone.sessionId AND session.endedAt IS NULL AND session.expiresAt > :now';
    // Without a lock, because that would also hold up everybody who is signed in.
    const old = await this.db
      .createQueryBuilder(PushDevice, 'phone')
      .select(['phone.id', 'phone.sessionId'])
      .leftJoin(Session, 'session', open, { now })
      .where('session.id IS NULL')
      .getMany();
    let removed = 0;
    for (let start = 0; start < old.length; start += BATCH) {
      const group = old.slice(start, start + BATCH);
      // A phone on which somebody signed in again meanwhile has another session.
      const where = { id: In(group.map(({ id }) => id)), sessionId: In(group.map(({ sessionId }) => sessionId)) };
      removed += await inTransaction(this.db, (tx) => removeMany(tx, PushDevice, where));
    }
    return removed;
  }
}
