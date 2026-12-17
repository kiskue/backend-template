import { randomInt, randomUUIDv7 } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { DelayedError, type Job as QueuedJob, UnrecoverableError, Worker } from 'bullmq';
import type { DataSource } from 'typeorm';
import type { AppConfig } from '../config/config.js';
import { runWithContext } from '../context.js';
import type { Logger } from '../logging/logger.js';
import { sanitize, scrubText } from '../logging/sanitize.js';
import { growingDelay, type JobContext, type JobHandler, PLACES, type Schedule, SECOND } from './define.js';
import { JobRun } from './job-run.entity.js';
import { OutboxMessage } from './outbox-message.entity.js';
import type { Outbox } from './outbox.js';
import { connectForQueue, type JobQueue, jobOptions, QUEUE, queuePrefix } from './queue.js';

const SCHEDULED = 'schedule:';
const SCHEDULE_ATTEMPTS = 3;
/** A job that stops the whole process this often, for example by using all memory, is the reason itself. */
const MOST_CRASHES = 5;

export interface WorkerParts<Services> {
  config: AppConfig;
  logger: Logger;
  db: DataSource;
  jobs: JobQueue;
  outbox: Outbox;
  services: Services;
  handlers: JobHandler<Services>[];
  schedules: Schedule<Services>[];
  /** Called when a job has failed for the last time. */
  onFailure: (failure: { job: string; error: string }) => Promise<unknown>;
  /** Called every few seconds while the worker is alive. */
  onTick?: () => Promise<void>;
  retryDelay?: (attempt: number) => number;
  tickMs?: number;
}

/** Runs saved jobs and scheduled jobs. Several workers can run at the same time and share the work. */
export class JobWorker<Services> {
  private readonly worker: Worker;
  private readonly connection: ReturnType<typeof connectForQueue>;
  private readonly handlers: Map<string, JobHandler<Services>>;
  private readonly schedules: Map<string, Schedule<Services>>;
  /** How many of each kind of job run right now. */
  private readonly running = new Map<string, number>();
  private readonly stopping = new AbortController();
  private readonly ticking: Promise<void>;

  constructor(private readonly parts: WorkerParts<Services>) {
    const { config, logger, handlers, schedules, retryDelay = growingDelay } = parts;
    this.handlers = new Map(handlers.map((handler) => [handler.job.name, handler]));
    this.schedules = new Map(schedules.map((schedule) => [schedule.name, schedule]));
    this.connection = connectForQueue(config);
    this.worker = new Worker(QUEUE, (job, token) => this.process(job, token), {
      connection: this.connection,
      prefix: queuePrefix(config),
      concurrency: PLACES,
      // After a crash another worker takes over. More than MOST_CRASHES, so that our own code gives up first.
      maxStalledCount: 10,
      settings: { backoffStrategy: retryDelay },
    });
    this.worker.on('error', (error) => logger.warn({ err: error }, 'Worker connection'));
    this.ticking = this.tick();
  }

  /** Waits for running jobs, then stops. */
  async close(): Promise<void> {
    this.stopping.abort();
    await this.worker.close();
    await this.ticking;
    this.connection.disconnect();
  }

  private async process(job: QueuedJob, token?: string): Promise<void> {
    const { name } = job;
    if (name.startsWith(SCHEDULED)) return this.runSchedule(job, name.slice(SCHEDULED.length));
    const running = this.running.get(name) ?? 0;
    if (running >= (this.handlers.get(name)?.job.atOnce ?? PLACES)) {
      // It comes back in a moment, which doesn't count as a try. Not all at once, when there are many.
      await job.moveToDelayed(Date.now() + randomInt(SECOND, 2 * SECOND), token);
      throw new DelayedError();
    }
    this.running.set(name, running + 1);
    try {
      await this.runMessage(job);
    } finally {
      this.running.set(name, (this.running.get(name) ?? 1) - 1);
    }
  }

  private async runMessage(job: QueuedJob): Promise<void> {
    const { db, services, logger } = this.parts;
    const messages = db.getRepository(OutboxMessage);
    const id = job.id ?? '';
    const message = await messages.findOneBy({ id });
    // Already done: the process stopped between finishing the work and telling Redis.
    if (!message || message.failedAt) return;
    await runWithContext({ requestId: message.requestId, actor: { type: 'job', id: message.type } }, async () => {
      const started = performance.now();
      try {
        refuseAfterCrashes(job);
        // Both can be right for the new version, while a worker with the old one still runs during a deploy.
        const handler = this.handlers.get(message.type);
        if (!handler) throw new Error(`No handler for "${message.type}"`);
        const payload = handler.job.schema.safeParse(JSON.parse(message.payload));
        if (!payload.success) throw new Error('The saved data does not fit this version of the code');
        await handler.run(payload.data, services, this.contextOf(job));
        await messages.delete({ id });
        logger.info({ job: message.type, id, ms: Math.round(performance.now() - started) }, 'Job done');
      } catch (error) {
        await this.failed(job, message.type, error, async (text) => {
          await messages.update({ id }, { failedAt: new Date(), error: text });
        });
      }
    });
  }

  private async runSchedule(job: QueuedJob, name: string): Promise<void> {
    const { db, services } = this.parts;
    const schedule = this.schedules.get(name);
    // Left over from an earlier version. `restoreSchedules` removes it.
    if (!schedule) return;
    const runs = db.getRepository(JobRun);
    const startedAt = new Date();
    await runWithContext({ requestId: randomUUIDv7(), actor: { type: 'job', id: name } }, async () => {
      try {
        refuseAfterCrashes(job);
        const details = (await schedule.run(services, this.contextOf(job))) ?? null;
        await runs.insert({ name, startedAt, finishedAt: new Date(), status: 'done', details: details as object });
      } catch (error) {
        await runs
          .insert({ name, startedAt, finishedAt: new Date(), status: 'failed', error: textOf(error) })
          .catch(() => undefined);
        await this.failed(job, name, error);
      }
    });
  }

  private contextOf(job: QueuedJob): JobContext {
    return { logger: this.parts.logger, attempt: job.attemptsMade + 1, signal: this.stopping.signal };
  }

  /** Throws again, so the queue plans the next attempt. After the last one it raises an alert. */
  private async failed(
    job: QueuedJob,
    name: string,
    error: unknown,
    giveUp?: (text: string) => Promise<void>,
  ): Promise<never> {
    const { logger, onFailure } = this.parts;
    const attempt = job.attemptsMade + 1;
    const last = error instanceof UnrecoverableError || attempt >= (job.opts.attempts ?? 1);
    logger[last ? 'error' : 'warn'](
      { err: error, job: name, id: job.id, attempt },
      last ? 'Job failed' : 'Job failed, it will run again',
    );
    if (last) {
      await giveUp?.(textOf(error));
      await onFailure({ job: name, error: textOf(error) });
    }
    throw error;
  }

  private async tick(): Promise<void> {
    const { outbox, onTick, logger, tickMs = 5 * SECOND } = this.parts;
    let healthy = true;
    let restoreAt = 0;
    while (!this.stopping.signal.aborted) {
      try {
        if (Date.now() >= restoreAt) {
          await this.restoreSchedules(restoreAt === 0);
          restoreAt = Date.now() + 12 * tickMs;
        }
        await outbox.relay();
        await onTick?.();
        if (!healthy) logger.info('Worker can reach MySQL and Redis again');
        healthy = true;
      } catch (error) {
        if (healthy) logger.error({ err: error }, 'Worker can not reach MySQL or Redis');
        healthy = false;
      }
      await wait(tickMs, undefined, { signal: this.stopping.signal }).catch(() => undefined);
    }
  }

  /** Puts the schedules into Redis. Later only the missing ones, in case Redis restarted empty. */
  private async restoreSchedules(all: boolean): Promise<void> {
    const { config } = this.parts;
    const { queue } = this.parts.jobs;
    const existing = new Set((await queue.getJobSchedulers()).map((scheduler) => scheduler.key));
    for (const { name, when } of this.schedules.values()) {
      if (!all && existing.has(name)) continue;
      const repeat = 'cron' in when ? { pattern: when.cron, tz: config.app.timezone } : { every: when.every };
      await queue.upsertJobScheduler(name, repeat, {
        name: `${SCHEDULED}${name}`,
        opts: jobOptions(SCHEDULE_ATTEMPTS),
      });
    }
    for (const name of existing) if (!this.schedules.has(name)) await queue.removeJobScheduler(name);
  }
}

function refuseAfterCrashes({ stalledCounter }: QueuedJob): void {
  if (stalledCounter < MOST_CRASHES) return;
  throw new UnrecoverableError(`The worker stopped ${stalledCounter} times in the middle of this job`);
}

const textOf = (error: unknown): string =>
  scrubText(String((sanitize(error) as { message?: unknown } | null)?.message ?? error)).slice(0, 2000);
