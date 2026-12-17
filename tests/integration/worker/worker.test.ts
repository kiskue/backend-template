import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HANDLERS, SCHEDULES } from '../../../src/jobs/index.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { JobRun } from '../../../src/platform/jobs/job-run.entity.js';
import { JobWorker } from '../../../src/platform/jobs/worker.js';
import { createTestContainer, type TestContainer } from '../../support/container.js';
import { silent, until } from '../../support/jobs.js';

let test: TestContainer;
let worker: JobWorker<TestContainer['container']>;
beforeAll(async () => {
  test = await createTestContainer();
  const { container } = test;
  worker = new JobWorker({
    ...container,
    services: container,
    handlers: HANDLERS,
    schedules: SCHEDULES,
    onFailure: ({ job, error }) => container.alerts.raise(`job.failed:${job}`, `The job "${job}" failed`, { error }),
    onTick: () => container.reportWorker(),
    tickMs: 100,
  });
});
afterAll(async () => {
  await worker.close();
  await test.stop();
});

describe('worker', () => {
  it('sends an email that was planned together with a change', async () => {
    const { container, emails } = test;
    const link = container.notifications.link('verify-email', 'tok');
    expect(link).toBe('https://app.test/verify-email#token=tok');
    await inTransaction(container.db, (tx) =>
      container.notifications.email(tx, 'juan@gmail.com', 'verify-email', { link }),
    );
    await until(() => emails.length === 1, 'the email was sent');
    expect(emails[0]).toMatchObject({ to: 'juan@gmail.com', subject: 'Confirm your email for Test Shop' });
  });

  it('reports that it is alive, so the API can tell when it stops', async () => {
    await until(async () => (await test.container.checks.worker()).here !== null, 'the heartbeat');
    const { commit } = test.app.config.app;
    expect(await test.container.checks.worker()).toEqual({ here: commit, any: commit });
  });

  it('can run every schedule', async () => {
    const context = { logger: silent, attempt: 1, signal: new AbortController().signal };
    for (const { name, run } of SCHEDULES) {
      await expect(Promise.resolve(run(test.container, context)), name).resolves.not.toThrow();
    }
  });

  it('has the schedules in Redis, each with its own name', async () => {
    const names = async () => (await test.container.jobs.queue.getJobSchedulers()).map((found) => found.key).sort();
    await until(async () => (await names()).length === SCHEDULES.length, 'all schedules exist');
    expect(await names()).toEqual(SCHEDULES.map((schedule) => schedule.name).sort());
  });

  it('keeps a record of scheduled runs and forgets it after 90 days', async () => {
    const runs = test.container.db.getRepository(JobRun);
    const at = (days: number) => new Date(Date.now() - days * 86_400_000);
    for (const days of [91, 89]) {
      await runs.insert({ name: 'old', startedAt: at(days), finishedAt: at(days), status: 'done' });
    }
    const context = { logger: silent, attempt: 1, signal: new AbortController().signal };
    await SCHEDULES.find((schedule) => schedule.name === 'cleanup.job-history')?.run(test.container, context);
    expect(await runs.countBy({ name: 'old' })).toBe(1);
  });
});
