import { setTimeout as wait } from 'node:timers/promises';
import { type JobsOptions, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { AppConfig } from '../config/config.js';
import type { Logger } from '../logging/logger.js';

export const QUEUE = 'jobs';
export const queuePrefix = (config: AppConfig): string => `${config.redis.prefix}:queue`;

/** A failed job is kept in MySQL, so Redis doesn't have to keep anything. */
const CLEAN_UP = { removeOnComplete: true, removeOnFail: true } as const;

export interface QueuedMessage {
  id: string;
  type: string;
  attempts: number;
  runAt: Date;
}

/** Gives job IDs to Redis, where a worker picks them up. */
export class JobQueue {
  private constructor(
    private readonly bull: Queue,
    private readonly connection: Redis,
  ) {}

  /** Without Redis the app still starts. Saved jobs then wait in MySQL. */
  static async connect(config: AppConfig, logger: Logger): Promise<JobQueue> {
    const connection = connectForQueue(config);
    const bull = new Queue(QUEUE, { connection, prefix: queuePrefix(config) });
    // Redis being down is already reported by the main connection.
    bull.on('error', (error) => logger.debug({ err: error }, 'Job queue connection'));
    const ready = new Promise((resolve) => connection.once('ready', resolve));
    // Without `ref`, the rest of the 3 seconds doesn't hold up a command that is done.
    await Promise.race([ready, wait(3000, undefined, { ref: false })]);
    return new JobQueue(bull, connection);
  }

  /** The queue itself. Throws at once when Redis is down, because it would otherwise wait for it. */
  get queue(): Queue {
    if (this.connection.status !== 'ready') throw new Error('Redis is not connected');
    return this.bull;
  }

  /** Adding an ID that is still in the queue does nothing, so this is always safe to repeat. */
  async push(messages: QueuedMessage[]): Promise<void> {
    if (messages.length === 0) return;
    await this.queue.addBulk(
      messages.map(({ id, type, attempts, runAt }) => ({
        name: type,
        data: {},
        opts: { ...jobOptions(attempts), jobId: id, delay: Math.max(0, runAt.getTime() - Date.now()) },
      })),
    );
  }

  async close(): Promise<void> {
    if (this.connection.status === 'ready') await this.bull.close();
    this.connection.disconnect();
  }
}

export const jobOptions = (attempts: number) =>
  ({ ...CLEAN_UP, attempts, backoff: { type: 'growing' } }) satisfies JobsOptions;

/** The queue library waits for Redis by itself, so commands must not give up. */
export function connectForQueue(config: AppConfig): Redis {
  const connection = new Redis(config.redis.url, {
    connectTimeout: 5000,
    maxRetriesPerRequest: null,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5000),
  });
  // Without a listener, a lost connection would stop the whole process.
  connection.on('error', () => undefined);
  return connection;
}
