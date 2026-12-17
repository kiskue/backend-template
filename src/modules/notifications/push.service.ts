import type { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { inTransaction, removeMany } from '../../platform/db/transaction.js';
import { DAY, defineJob, growingDelay, MINUTE, SECOND } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Logger } from '../../platform/logging/logger.js';
import { Session } from '../auth/session.entity.js';
import { User } from '../users/user.entity.js';
import type { AlertService } from './alert.service.js';
import { type ExpoClient, ExpoError, MAX_MESSAGES, type PushMessage, UNREADABLE } from './expo-client.js';
import { MutedCategory, Notification, PushDevice } from './notification.entity.js';

/** With `session` when the change that the entry is about ended that session: the phone still gets this one. */
const target = z.strictObject({ phone: z.uuid(), entry: z.uuid(), session: z.uuid().optional() });
export const sendPush = defineJob('push.send', z.strictObject({ targets: z.array(target).max(MAX_MESSAGES) }), {
  atOnce: 3,
});

/** A phone as it was when it got a push. `registeredAt` changes whenever its app says that it is still there. */
const registration = z.strictObject({ phone: z.uuid(), registeredAt: z.iso.datetime() });
const sent = registration.extend({ ticket: z.string() });
export const checkPush = defineJob('push.check', z.strictObject({ sent: z.array(sent).max(MAX_MESSAGES) }), {
  atOnce: 2,
});

/** Expo says to ask for receipts after this long. */
const RECEIPTS_AFTER = 15 * MINUTE;
/** How long a phone that is off still gets a push. Without this, Google and Apple keep it for 4 weeks. */
const TTL = 3 * DAY;

/** Nobody can fix this here: the person removed the app. */
const APP_REMOVED = 'DeviceNotRegistered';
/** With these, nobody gets a push until somebody corrects something. */
const OUR_MISTAKE = new Set(['InvalidCredentials', 'MismatchSenderId', UNREADABLE]);

type Entry = Notification & { phones: PushDevice[] };
type Problem = z.output<typeof registration> & { code: string };

export interface PushParts {
  db: DataSource;
  outbox: Outbox;
  alerts: AlertService;
  logger: Logger;
  /** Without it, messages are only in the inbox. */
  expo: ExpoClient | undefined;
}

/** Shows new inbox entries on people's phones. */
export class PushService {
  constructor(private readonly parts: PushParts) {}

  /**
   * Plans the pushes for new entries, in the transaction that saves them. The worker sends them. `signedOut` are
   * sessions that the change these entries are about has just ended. Their phones get these entries, and nothing later.
   */
  async plan(tx: EntityManager, entryIds: string[], signedOut: string[] = []): Promise<void> {
    if (!this.parts.expo) return;
    const entries = await this.wanted(tx, entryIds, signedOut);
    const targets = entries.flatMap(({ id: entry, phones }) =>
      phones.map(({ id: phone, sessionId }) =>
        signedOut.includes(sessionId) ? { phone, entry, session: sessionId } : { phone, entry },
      ),
    );
    for (let start = 0; start < targets.length; start += MAX_MESSAGES) {
      await this.parts.outbox.add(tx, sendPush, { targets: targets.slice(start, start + MAX_MESSAGES) });
    }
  }

  async send({ targets }: z.output<typeof sendPush.schema>): Promise<void> {
    const { db, expo, outbox } = this.parts;
    if (!expo) return;
    const planned = new Map(targets.map((one) => [`${one.phone} ${one.entry}`, one]));
    const signedOut = targets.flatMap(({ session }) => (session ? [session] : []));
    // Expo can be down for hours, so this looks again who wants it.
    const entries = await this.wanted(db.manager, [...new Set(targets.map(({ entry }) => entry))], signedOut);
    const unread = await this.countUnread(entries.map(({ userId }) => userId));
    const ready = entries.flatMap((entry) =>
      entry.phones.flatMap((phone) => {
        const aim = planned.get(`${phone.id} ${entry.id}`);
        const message = toMessage(entry, phone, unread.get(entry.userId) ?? 0);
        return aim ? [{ aim, phone, message }] : [];
      }),
    );
    if (ready.length === 0) return;
    const outcomes = await expo.send(ready.map(({ message }) => message));
    const accepted: z.output<typeof sent>[] = [];
    const problems: Problem[] = [];
    const later: z.output<typeof target>[] = [];
    for (const [index, { aim, phone }] of ready.entries()) {
      const outcome = outcomes[index];
      const registered = { phone: phone.id, registeredAt: phone.updatedAt.toISOString() };
      if (!outcome || 'error' in outcome) later.push(aim);
      else if ('ticket' in outcome) accepted.push({ ...registered, ticket: outcome.ticket });
      else problems.push({ ...registered, code: outcome.problem });
    }
    const stopped = outcomes.find((outcome) => 'error' in outcome);
    if (stopped) await this.reportRefusal(stopped.error);
    // Nobody got it, so this job runs again.
    if (stopped && later.length === ready.length) throw stopped.error;
    await inTransaction(db, async (tx) => {
      if (accepted.length > 0) await outbox.add(tx, checkPush, { sent: accepted }, { delayMs: RECEIPTS_AFTER });
      // What Expo has must not go out again, so the others get a job of their own.
      if (later.length > 0) await outbox.add(tx, sendPush, { targets: later }, { delayMs: growingDelay(1) });
    });
    await this.solve(problems, outcomes.length);
  }

  /** Asks what became of the pushes that Expo accepted. */
  async check({ sent }: z.output<typeof checkPush.schema>): Promise<void> {
    const { expo } = this.parts;
    if (!expo) return;
    const receipts = await expo.receipts(sent.map(({ ticket }) => ticket)).catch(async (error: unknown) => {
      await this.reportRefusal(error);
      throw error;
    });
    const problems = sent.flatMap(({ ticket, ...registered }) => {
      const code = receipts.get(ticket);
      return code ? [{ ...registered, code }] : [];
    });
    await this.solve(problems, receipts.size);
  }

  /**
   * Unread entries, each with the phones that may get a push for it now: the person is active, is signed in on that
   * phone or was until the change that the entry is about (`signedOut`), and has not switched this kind of message off.
   */
  private async wanted(manager: EntityManager, entryIds: string[], signedOut: string[] = []): Promise<Entry[]> {
    if (entryIds.length === 0) return [];
    const open =
      signedOut.length > 0 ? '(session.endedAt IS NULL OR session.id IN (:...signedOut))' : 'session.endedAt IS NULL';
    const signedIn = `session.id = phone.sessionId AND ${open} AND session.expiresAt > :now`;
    const entries = await manager
      .createQueryBuilder(Notification, 'entry')
      .innerJoin(User, 'user', "user.id = entry.userId AND user.status = 'active'")
      .innerJoinAndMapMany('entry.phones', PushDevice, 'phone', 'phone.userId = entry.userId')
      .innerJoin(Session, 'session', signedIn, { now: new Date(), signedOut })
      .leftJoin(MutedCategory, 'muted', 'muted.userId = entry.userId AND muted.category = entry.category')
      .where('entry.id IN (:...entryIds) AND entry.readAt IS NULL AND muted.id IS NULL', { entryIds })
      .getMany();
    return entries as Entry[];
  }

  private async countUnread(userIds: string[]): Promise<Map<string, number>> {
    if (userIds.length === 0) return new Map();
    const rows = await this.parts.db
      .createQueryBuilder(Notification, 'entry')
      .select('entry.userId', 'userId')
      .addSelect('COUNT(*)', 'count')
      .where('entry.userId IN (:...userIds) AND entry.readAt IS NULL', { userIds })
      .groupBy('entry.userId')
      .getRawMany<{ userId: string; count: string }>();
    return new Map(rows.map(({ userId, count }) => [userId, Number(count)]));
  }

  private async reportRefusal(error: unknown): Promise<void> {
    if (error instanceof ExpoError && error.refusesUs) await this.warn(error.code);
  }

  /** `answers` is how many messages Expo said something about. */
  private async solve(problems: Problem[], answers: number): Promise<void> {
    for (const { code, phone, registeredAt } of problems) {
      if (code !== APP_REMOVED) this.parts.logger.warn({ code }, 'A push was not delivered');
      else {
        // One that registered again since then has the app, on an iPhone even with the same token.
        const registered = { id: phone, updatedAt: new Date(registeredAt) };
        await inTransaction(this.parts.db, (tx) => removeMany(tx, PushDevice, registered));
      }
    }
    const codes = new Set(problems.map(({ code }) => code));
    // Several phones and the same reason for each of them, so it is hardly about one phone.
    const isEverybody = problems.length === answers && answers > 1 && codes.size === 1;
    for (const code of codes) {
      if (OUR_MISTAKE.has(code) || (isEverybody && code !== APP_REMOVED)) await this.warn(code);
    }
  }

  /** Once a day for each reason, because it stays like this until somebody corrects it. */
  private async warn(code: string): Promise<void> {
    await this.parts.alerts.raise(`push.refused.${code}`, 'Pushes to phones are refused', { reason: code }, DAY);
  }
}

/** Never put anything in here that says something about the person. It passes other companies and locked phones. */
function toMessage(entry: Entry, { pushToken, language }: PushDevice, unread: number): PushMessage {
  const { title, push } = entry.texts[language] ?? entry.texts.en;
  return {
    to: pushToken,
    title,
    body: push,
    data: { notificationId: entry.id, userId: entry.userId, screen: entry.screen, id: entry.targetId },
    channelId: entry.category,
    sound: 'default',
    priority: 'high',
    badge: unread,
    ttl: TTL / SECOND,
    // A job can run twice. The phone then replaces the first message instead of showing two.
    tag: entry.id,
    collapseId: entry.id,
  };
}
