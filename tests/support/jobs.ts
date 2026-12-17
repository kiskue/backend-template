import { pino } from 'pino';
import type { JobHandler, Schedule } from '../../src/platform/jobs/define.js';
import { Outbox } from '../../src/platform/jobs/outbox.js';
import { JobQueue } from '../../src/platform/jobs/queue.js';
import { JobWorker, type WorkerParts } from '../../src/platform/jobs/worker.js';
import type { AppDatabase } from './app-database.js';

export const silent = pino({ level: 'silent' });

/** Waits until `check` is true, and fails with a clear message when it never is. */
export async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  ms = 10_000,
  pause = 25,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Waited ${ms} ms, but never: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/** A queue and any number of workers on the test servers, all closed by `stop()`. */
export async function startJobs(app: AppDatabase) {
  const jobs = await JobQueue.connect(app.config, silent);
  const outbox = new Outbox(app.db, jobs, silent);
  const failures: { job: string; error: string }[] = [];
  const workers: JobWorker<object>[] = [];
  return {
    jobs,
    outbox,
    failures,
    work(parts: { handlers?: JobHandler<object>[]; schedules?: Schedule<object>[] } & Partial<WorkerParts<object>>) {
      const worker = new JobWorker<object>({
        config: app.config,
        logger: silent,
        db: app.db,
        jobs,
        outbox,
        services: {},
        handlers: [],
        schedules: [],
        onFailure: (failure) => Promise.resolve(void failures.push(failure)),
        retryDelay: (attempt) => attempt * 50,
        tickMs: 100,
        ...parts,
      });
      workers.push(worker);
      return worker;
    },
    async stop() {
      await Promise.all(workers.splice(0).map((worker) => worker.close()));
      await jobs.queue.obliterate({ force: true });
      await jobs.close();
    },
  };
}
