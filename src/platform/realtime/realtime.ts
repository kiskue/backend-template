import type { Redis } from 'ioredis';
import type { EntityManager } from 'typeorm';
import type { AppConfig } from '../config/config.js';
import { onCommit } from '../db/transaction.js';
import type { Logger } from '../logging/logger.js';
import type { Message } from './define.js';

/** What the API processes hear through Redis. Without an event it means: close these sockets. */
export interface Delivery {
  rooms: string[];
  event?: string;
  payload?: unknown;
}

export const userRoom = (userId: string): string => `user:${userId}`;
export const sessionRoom = (sessionId: string): string => `session:${sessionId}`;
export const channelOf = (config: AppConfig): string => `${config.redis.prefix}:realtime`;

/**
 * Reaches people who have the app open, from the API, the worker and commands. Every API process hears it
 * through Redis and passes it on to its own sockets.
 */
export class Realtime {
  constructor(
    private readonly config: AppConfig,
    private readonly redis: Redis,
    private readonly logger: Logger,
  ) {}

  /**
   * Tells these users that something changed, as soon as the change is saved. Use `null` instead of a
   * transaction when nothing is saved. Never fails: whoever misses it sees the change on the next load.
   */
  send<Payload>(
    tx: EntityManager | null,
    userIds: Iterable<string>,
    message: Message<Payload>,
    payload: Payload,
  ): void {
    const rooms = [...new Set(userIds)].map(userRoom);
    const delivery = { rooms, event: message.name, payload: message.schema.parse(payload) };
    if (tx) onCommit(tx, () => void this.publish(delivery));
    else void this.publish(delivery);
  }

  /** Closes the sockets of sessions that ended. */
  endSessions(sessionIds: string[]): void {
    void this.publish({ rooms: sessionIds.map(sessionRoom) });
  }

  private async publish(delivery: Delivery): Promise<void> {
    if (!this.config.app.realtime || delivery.rooms.length === 0) return;
    try {
      await this.redis.publish(channelOf(this.config), JSON.stringify(delivery));
    } catch (error) {
      this.logger.warn({ err: error, event: delivery.event }, 'Realtime message not sent');
    }
  }
}
