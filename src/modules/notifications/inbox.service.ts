import { type DataSource, IsNull, LessThan, LessThanOrEqual } from 'typeorm';
import { z } from 'zod';
import { notFound } from '../../platform/errors.js';
import { defineMessage } from '../../platform/realtime/define.js';
import type { Realtime } from '../../platform/realtime/realtime.js';
import { Notification } from './notification.entity.js';

const KEEP_DAYS = 90;

/** Tells a person's open apps to load the inbox and its number again. */
export const inboxChanged = defineMessage('inbox.changed', z.strictObject({ id: z.uuid() }));

/** What people see and do in their inbox. `NotificationsService` puts the messages in. */
export class InboxService {
  constructor(
    private readonly db: DataSource,
    private readonly realtime: Realtime,
  ) {}

  /** Newest first. Returns one more than `limit` when there are more. */
  list(userId: string, { before, limit }: { before?: string | undefined; limit: number }): Promise<Notification[]> {
    return this.entries.find({
      where: { userId, ...(before === undefined ? {} : { id: LessThan(before) }) },
      order: { id: 'DESC' },
      take: limit + 1,
    });
  }

  countUnread(userId: string): Promise<number> {
    return this.entries.countBy({ userId, readAt: IsNull() });
  }

  async markRead(userId: string, id: string): Promise<void> {
    const { affected } = await this.entries.update({ id, userId, readAt: IsNull() }, { readAt: new Date() });
    if (affected) this.realtime.send(null, [userId], inboxChanged, { id });
    else if (!(await this.entries.existsBy({ id, userId }))) throw notFound('Notification');
  }

  /** `upTo` is the newest one that the app has shown. Whatever arrived after it stays unread. */
  async markAllRead(userId: string, upTo?: string): Promise<void> {
    const unread = { userId, readAt: IsNull() };
    const newest = await this.entries.findOne({
      where: { ...unread, ...(upTo === undefined ? {} : { id: LessThanOrEqual(upTo) }) },
      order: { id: 'DESC' },
    });
    if (!newest) return;
    await this.entries.update({ ...unread, id: LessThanOrEqual(newest.id) }, { readAt: new Date() });
    this.realtime.send(null, [userId], inboxChanged, { id: newest.id });
  }

  async removeOld(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - KEEP_DAYS * 86_400_000);
    return (await this.entries.delete({ createdAt: LessThan(before) })).affected ?? 0;
  }

  private get entries() {
    return this.db.getRepository(Notification);
  }
}
