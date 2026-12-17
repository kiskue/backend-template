import { randomUUIDv7 } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Brackets, type DataSource, type EntityManager, In } from 'typeorm';
import { getContext } from '../context.js';
import { onCommit } from '../db/transaction.js';
import type { Logger } from '../logging/logger.js';
import type { Job } from './define.js';
import { OutboxMessage } from './outbox-message.entity.js';
import type { JobQueue, QueuedMessage } from './queue.js';

const BATCH = 500;
/** Messages younger than this are being pushed right now by the process that saved them. */
const GRACE_MS = 2000;
/** Redis may have lost it after this long, for example in a restart. */
const REPEAT_MS = 5 * 60_000;

export class Outbox {
  private readonly pushing = new Set<Promise<void>>();

  constructor(
    private readonly db: DataSource,
    private readonly queue: Pick<JobQueue, 'push'>,
    private readonly logger: Logger,
  ) {}

  /**
   * Saves a job in the same transaction as the change that causes it. If that change is rolled back the
   * job never existed, and once it is saved the job can't get lost.
   */
  async add<Payload>(
    tx: EntityManager,
    job: Job<Payload>,
    payload: Payload,
    { delayMs = 0 }: { delayMs?: number } = {},
  ): Promise<string> {
    const message = {
      id: randomUUIDv7(),
      type: job.name,
      payload: JSON.stringify(job.schema.parse(payload)),
      attempts: job.attempts,
      requestId: getContext().requestId,
      runAt: new Date(Date.now() + delayMs),
    };
    await tx.insert(OutboxMessage, message);
    onCommit(tx, () => {
      const push: Promise<void> = this.pushNow(message).finally(() => this.pushing.delete(push));
      this.pushing.add(push);
    });
    return message.id;
  }

  /** Waits for jobs that are on their way to Redis. Call it before closing the connections. */
  async settled(): Promise<void> {
    await Promise.race([Promise.all(this.pushing), wait(2000, undefined, { ref: false })]);
  }

  private async pushNow(message: QueuedMessage): Promise<void> {
    try {
      await this.queue.push([message]);
      await this.markQueued([message.id], new Date());
    } catch (error) {
      // The worker's relay finds it again.
      this.logger.warn({ err: error, job: message.type, id: message.id }, 'Job saved, but not queued yet');
    }
  }

  /** Queues what is saved but may not be in Redis. Runs every few seconds in the worker. */
  async relay(now = new Date()): Promise<number> {
    const before = (ms: number) => new Date(now.getTime() - ms);
    const messages = await this.db
      .getRepository(OutboxMessage)
      .createQueryBuilder('message')
      .select(['message.id', 'message.type', 'message.attempts', 'message.runAt'])
      .where('message.failedAt IS NULL')
      .andWhere(
        new Brackets((either) =>
          either
            .where('message.queuedAt IS NULL AND message.createdAt < :fresh', { fresh: before(GRACE_MS) })
            .orWhere('message.queuedAt < :stale', { stale: before(REPEAT_MS) }),
        ),
      )
      .orderBy('message.queuedAt')
      .limit(BATCH)
      .getMany();
    if (messages.length === 0) return 0;
    await this.queue.push(messages);
    await this.markQueued(
      messages.map((message) => message.id),
      now,
    );
    return messages.length;
  }

  private async markQueued(ids: string[], at: Date): Promise<void> {
    await this.db.getRepository(OutboxMessage).update({ id: In(ids) }, { queuedAt: at });
  }
}
