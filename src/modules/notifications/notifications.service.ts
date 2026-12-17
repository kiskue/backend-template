import { type EntityManager, In, Not } from 'typeorm';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config/config.js';
import { defineJob } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Realtime } from '../../platform/realtime/realtime.js';
import { User } from '../users/user.entity.js';
import { type Language, LANGUAGES, type NotificationKind } from './define.js';
import { inboxChanged } from './inbox.service.js';
import type { Mailer } from './mailer.js';
import { Notification } from './notification.entity.js';
import type { PushService } from './push.service.js';
import { SECURITY, type SecurityData, type SecurityName } from './security-messages.js';
import { type EmailData, type EmailName, renderEmail } from './templates.js';

export const sendEmail = defineJob(
  'email.send',
  z.strictObject({ to: z.email(), template: z.string(), data: z.record(z.string(), z.string()) }),
);

/** People in one query. */
const BATCH = 500;

export interface NotificationsParts {
  config: AppConfig;
  outbox: Outbox;
  mailer: Mailer;
  realtime: Realtime;
  push: PushService;
}

export class NotificationsService {
  constructor(private readonly parts: NotificationsParts) {}

  /** Plans an email in the same transaction as the change it is about. The worker sends it. */
  async email<Name extends EmailName>(
    tx: EntityManager,
    to: string,
    template: Name,
    data: EmailData[Name],
  ): Promise<void> {
    await this.parts.outbox.add(tx, sendEmail, { to, template, data: data });
  }

  async deliver({ to, template, data }: { to: string; template: string; data: Record<string, string> }): Promise<void> {
    const { mailer, config } = this.parts;
    await mailer.send(to, renderEmail(template as EmailName, data as never, config.app.title));
  }

  /**
   * Puts a message in the inbox of these people and plans a push to their phones, in the same transaction as the
   * change it is about. A tap opens the screen of this kind of message, and shows the record with the UUID `data.id`.
   */
  async tell<Data extends object>(
    tx: EntityManager,
    to: string | string[],
    kind: NotificationKind<Data>,
    data: NoInfer<Data> & { id?: string },
  ): Promise<void> {
    await this.save(tx, [to].flat(), kind, data, []);
  }

  /**
   * Tells a person what happens to their account: by email, in the inbox and on their phones. When the change ended
   * sessions, give their IDs as `signedOut`. Their phones then get this message too, but nothing after it, so the
   * person hears about the change even when somebody else made it.
   */
  async warn<Name extends SecurityName>(
    tx: EntityManager,
    user: Pick<User, 'id' | 'email'>,
    name: Name,
    data: SecurityData<Name>,
    signedOut: string[] = [],
  ): Promise<void> {
    await this.email(tx, user.email, name, { ...data, when: this.time() } as unknown as EmailData[Name]);
    await this.save(tx, [user.id], SECURITY[name], data, signedOut);
  }

  private async save<Data extends object>(
    tx: EntityManager,
    to: string[],
    kind: NotificationKind<Data>,
    data: Data & { id?: string },
    signedOut: string[],
  ): Promise<void> {
    if (data.id !== undefined && !z.uuid().safeParse(data.id).success) {
      throw new Error('The "id" of a message must be the UUID of the record that a tap opens');
    }
    const { category, screen } = kind;
    const write = (language: Language) => {
      const { title, push, inbox } = kind[language];
      return [language, { title, push, text: typeof inbox === 'string' ? inbox : inbox(data) }];
    };
    const texts = Object.fromEntries(LANGUAGES.map(write)) as Notification['texts'];
    const message = { category, screen, texts, targetId: data.id ?? null };
    const ids = [...new Set(to)];
    for (let start = 0; start < ids.length; start += BATCH) {
      const where = { id: In(ids.slice(start, start + BATCH)), status: Not('erased' as const) };
      const people = await tx.find(User, { where, select: { id: true } });
      const entries = people.map(({ id: userId }) =>
        Object.assign(new Notification(), { ...message, userId, readAt: null }),
      );
      await tx.insert(Notification, entries);
      for (const { id, userId } of entries) this.parts.realtime.send(tx, [userId], inboxChanged, { id });
      const entryIds = entries.map(({ id }) => id);
      await this.parts.push.plan(tx, entryIds, signedOut);
    }
  }

  /** The secret part comes after "#", which browsers don't send to servers, so it never ends up in logs. */
  link(page: string, token: string): string {
    return `${this.parts.config.app.webUrl}/${page}#token=${token}`;
  }

  /** `16 December 2026, 14:05 (Asia/Manila)` */
  time(date = new Date()): string {
    const timeZone = this.parts.config.app.timezone;
    const text = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone }).format(date);
    return `${text.replace(' at ', ', ')} (${timeZone})`;
  }
}
