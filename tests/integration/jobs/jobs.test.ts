import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { getContext, runWithContext } from '../../../src/platform/context.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { defineJob, jobFactory } from '../../../src/platform/jobs/define.js';
import { JobRun } from '../../../src/platform/jobs/job-run.entity.js';
import { OutboxMessage } from '../../../src/platform/jobs/outbox-message.entity.js';
import { Outbox } from '../../../src/platform/jobs/outbox.js';
import { growingDelay } from '../../../src/platform/jobs/define.js';
import { connectForQueue } from '../../../src/platform/jobs/queue.js';
import { type AppDatabase, createAppDatabase } from '../../support/app-database.js';
import { silent, startJobs, until } from '../../support/jobs.js';

const { handle, schedule } = jobFactory<object>();
const greet = defineJob('test.greet', z.strictObject({ name: z.string() }), { attempts: 3 });

let app: AppDatabase;
let kit: Awaited<ReturnType<typeof startJobs>>;
beforeAll(async () => {
  app = await createAppDatabase();
});
afterAll(() => app.drop());
beforeEach(async () => {
  kit = await startJobs(app);
});
afterEach(async () => {
  await kit.stop();
  await app.admin.query('DELETE FROM outbox_messages; DELETE FROM job_runs');
});

const saved = () => app.db.getRepository(OutboxMessage).find();
const add = (name: string, outbox = kit.outbox) => inTransaction(app.db, (tx) => outbox.add(tx, greet, { name }));
/** A server that stops right after saving, before it could tell Redis. */
const crashed = () => new Outbox(app.db, { push: () => Promise.reject(new Error('power cut')) }, silent);

describe('saved jobs', () => {
  it('run right after the change is saved, as that job and with the same request ID', async () => {
    const seen: unknown[] = [];
    kit.work({
      tickMs: 60_000,
      handlers: [handle(greet, ({ name }) => Promise.resolve(void seen.push({ name, ...getContext() })))],
    });
    const context = { requestId: '0190a000-0000-7000-8000-000000000001', actor: { type: 'user', id: 'u1' } } as const;
    await runWithContext(context, () => add('Peña 👍🏽'));
    await until(() => seen.length === 1, 'the job ran');
    expect(seen[0]).toMatchObject({
      name: 'Peña 👍🏽',
      requestId: context.requestId,
      actor: { type: 'job', id: 'test.greet' },
    });
    await until(async () => (await saved()).length === 0, 'the job was removed');
  });

  it('do not exist when the change is rolled back', async () => {
    let runs = 0;
    kit.work({ handlers: [handle(greet, () => Promise.resolve(void (runs += 1)))] });
    await expect(
      inTransaction(app.db, async (tx) => {
        await kit.outbox.add(tx, greet, { name: 'never' });
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect([runs, await saved()]).toEqual([0, []]);
  });

  it('are handed over before the connections close, so a short command ends without an error', async () => {
    let redisAnswers = () => undefined as void;
    const outbox = new Outbox(app.db, { push: () => new Promise((done) => (redisAnswers = done)) }, silent);
    await add('last words', outbox);
    const closing = outbox.settled();
    redisAnswers();
    await closing;
    expect(await saved()).toMatchObject([{ queuedAt: expect.any(Date) as Date }]);
  });

  it('do not hold up the closing when Redis never answers', async () => {
    const outbox = new Outbox(app.db, { push: () => new Promise(() => undefined) }, silent);
    await add('waiting', outbox);
    const start = Date.now();
    await outbox.settled();
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it('still run when the server stops right after saving', async () => {
    await add('survivor', crashed());
    const names: string[] = [];
    kit.work({ handlers: [handle(greet, ({ name }) => Promise.resolve(void names.push(name)))] });
    await until(() => names.length === 1, 'the relay found the job');
    expect(names).toEqual(['survivor']);
  });

  it('still run when Redis restarts empty', async () => {
    await add('first');
    await until(async () => Boolean((await saved())[0]?.queuedAt), 'the job was queued');
    await kit.jobs.queue.obliterate({ force: true });
    expect(await kit.outbox.relay()).toBe(0);
    expect(await kit.outbox.relay(new Date(Date.now() + 6 * 60_000))).toBe(1);
    const names: string[] = [];
    kit.work({ handlers: [handle(greet, ({ name }) => Promise.resolve(void names.push(name)))] });
    await until(() => names.length === 1, 'the job ran');
  });

  it('run once, however often they are queued and however many workers there are', async () => {
    const names: string[] = [];
    const handlers = [
      handle(greet, async ({ name }) => {
        names.push(name);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }),
    ];
    for (let i = 0; i < 3; i += 1) kit.work({ handlers });
    const later = new Date(Date.now() + 6 * 60_000);
    await Promise.all(Array.from({ length: 20 }, (_, i) => add(`n${i}`)));
    await Promise.all([kit.outbox.relay(later), kit.outbox.relay(later), kit.outbox.relay(later)]);
    await until(async () => (await saved()).length === 0, 'all jobs are done');
    expect([...names].sort()).toEqual(Array.from({ length: 20 }, (_, i) => `n${i}`).sort());
  });

  it('can wait before they run', async () => {
    let ranAt = 0;
    kit.work({ handlers: [handle(greet, () => Promise.resolve(void (ranAt = Date.now())))] });
    const start = Date.now();
    await inTransaction(app.db, (tx) => kit.outbox.add(tx, greet, { name: 'later' }, { delayMs: 800 }));
    await until(() => ranAt > 0, 'the job ran');
    expect(ranAt - start).toBeGreaterThanOrEqual(780);
  });

  it('of a kind that calls a slow system leave room for all others', async () => {
    const slow = defineJob('test.slow', z.strictObject({ number: z.int() }), { attempts: 1, atOnce: 2 });
    let answer = () => undefined as void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const started: number[] = [];
    const names: string[] = [];
    kit.work({
      handlers: [
        handle(slow, ({ number }) => {
          started.push(number);
          return answered;
        }),
        handle(greet, ({ name }) => Promise.resolve(void names.push(name))),
      ],
    });
    // More than a worker can do at the same time.
    await inTransaction(app.db, async (tx) => {
      for (let number = 0; number < 15; number += 1) await kit.outbox.add(tx, slow, { number });
    });
    try {
      await until(() => started.length >= 2, 'the first two run');
      await add('quick');
      await until(() => names.length === 1, 'the other job ran', 3000);
      expect(started).toHaveLength(2);
    } finally {
      answer();
    }
    await until(async () => (await saved()).length === 0, 'all jobs are done', 15_000);
    expect(started.sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, i) => i));
    // Waiting for a place is not a failed try.
    expect(kit.failures).toEqual([]);
  });

  it('keep their data encrypted in the database, and out of Redis', async () => {
    await add('very-private-link', crashed());
    const [rows] = await app.admin.query('SELECT payload FROM outbox_messages');
    expect(JSON.stringify(rows)).not.toContain('very-private-link');
    await kit.outbox.relay(new Date(Date.now() + 10_000));
    expect(JSON.stringify(await kit.jobs.queue.getJobs())).not.toContain('very-private-link');
    expect((await saved())[0]?.payload).toContain('very-private-link');
  });
});

describe('failing jobs', () => {
  it('are tried again, then kept with their error and reported once', async () => {
    const attempts: number[] = [];
    kit.work({
      handlers: [
        handle(greet, (_payload, _services, { attempt }) => {
          attempts.push(attempt);
          return Promise.reject(new Error('mail server said no, token=abc123'));
        }),
      ],
    });
    await add('unlucky');
    await until(() => kit.failures.length > 0, 'the failure was reported');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(attempts).toEqual([1, 2, 3]);
    expect(kit.failures).toEqual([{ job: 'test.greet', error: 'mail server said no, token=[hidden]' }]);
    expect((await saved())[0]).toMatchObject({ error: 'mail server said no, token=[hidden]' });
    expect((await saved())[0]?.failedAt).toBeInstanceOf(Date);
  });

  it('succeed when a later attempt works', async () => {
    let tries = 0;
    kit.work({
      handlers: [handle(greet, () => ((tries += 1) < 3 ? Promise.reject(new Error('busy')) : Promise.resolve()))],
    });
    await add('patient');
    await until(async () => (await saved()).length === 0, 'the job is done');
    expect([tries, kit.failures]).toEqual([3, []]);
  });

  it('wait for a worker that knows them, while an old one still runs during a deploy', async () => {
    const old = kit.work({ retryDelay: () => 1500 });
    await add('a new kind of job');
    const tried = async () => (await kit.jobs.queue.getJobs()).some((job) => job.attemptsMade === 1);
    await until(tried, 'the old worker tried it');
    await old.close();
    const names: string[] = [];
    kit.work({ handlers: [handle(greet, ({ name }) => Promise.resolve(void names.push(name)))] });
    await until(() => names.length === 1, 'the new worker did it');
    expect(kit.failures).toEqual([]);
  });

  it('are reported when no worker ever knows them', async () => {
    kit.work({});
    await add('nobody handles this');
    await until(() => kit.failures.length > 0, 'the failure was reported');
    expect(kit.failures).toEqual([{ job: 'test.greet', error: 'No handler for "test.greet"' }]);
  });

  it('are given up when they stop the whole worker again and again', async () => {
    const id = await add('uses all memory');
    const { queue } = kit.jobs;
    // What BullMQ counts when a worker disappears in the middle of a job.
    await until(async () => Boolean(await queue.getJob(id)), 'the job is in Redis');
    const redis = connectForQueue(app.config);
    await redis.hset(queue.toKey(id), 'stc', 5);
    redis.disconnect();
    let runs = 0;
    kit.work({ handlers: [handle(greet, () => Promise.resolve(void (runs += 1)))] });
    await until(() => kit.failures.length > 0, 'the failure was reported');
    const error = 'The worker stopped 5 times in the middle of this job';
    expect([runs, kit.failures]).toEqual([0, [{ job: 'test.greet', error }]]);
    expect((await saved())[0]).toMatchObject({ error, failedAt: expect.any(Date) as Date });
  });

  it('wait longer after each attempt, at most 2 hours', () => {
    const seconds = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((attempt) => growingDelay(attempt) / 1000);
    expect(seconds).toEqual([10, 30, 90, 270, 810, 2430, 7200, 7200, 7200]);
  });
});

describe('scheduled jobs', () => {
  it('run once per time, also with two workers, and leave a record', async () => {
    const runs: number[] = [];
    const every = schedule('test.every', { every: 500 }, () => {
      runs.push(Date.now());
      return Promise.resolve({ checked: runs.length });
    });
    kit.work({ schedules: [every] });
    kit.work({ schedules: [every] });
    await until(() => runs.length >= 4, 'four runs');
    const slots = new Set(runs.map((time) => Math.floor(time / 500)));
    expect(runs.length - slots.size).toBeLessThanOrEqual(1);
    await until(async () => (await app.db.getRepository(JobRun).count()) >= 4, 'four records');
    const [record] = await app.db.getRepository(JobRun).find({ order: { id: 'ASC' } });
    expect(record).toMatchObject({ name: 'test.every', status: 'done', details: { checked: 1 }, error: null });
  });

  it('use the time zone from the settings', async () => {
    kit.work({ schedules: [schedule('test.nightly', { cron: '15 2 * * *' }, () => Promise.resolve())] });
    await until(async () => (await kit.jobs.queue.getJobSchedulersCount()) === 1, 'the schedule exists');
    const [found] = await kit.jobs.queue.getJobSchedulers();
    const local = new Date(found?.next ?? 0).toLocaleTimeString('en-GB', { timeZone: 'Asia/Manila' });
    expect([found?.tz, local]).toEqual(['Asia/Manila', '02:15:00']);
  });

  it('are put back when Redis restarts empty, and removed when the code no longer has them', async () => {
    const names = async () => (await kit.jobs.queue.getJobSchedulers()).map((found) => found.key).sort();
    const first = kit.work({
      schedules: ['test.a', 'test.b'].map((name) => schedule(name, { every: 60_000 }, () => Promise.resolve())),
    });
    await until(async () => (await names()).length === 2, 'both schedules exist');
    await kit.jobs.queue.obliterate({ force: true });
    await until(async () => (await names()).length === 2, 'both schedules are back');
    await first.close();
    kit.work({ schedules: [schedule('test.a', { every: 60_000 }, () => Promise.resolve())] });
    await until(async () => (await names()).join() === 'test.a', 'the old schedule is gone');
  });

  it('are recorded and reported when they fail', async () => {
    kit.work({ schedules: [schedule('test.broken', { every: 60_000 }, () => Promise.reject(new Error('disk full')))] });
    await until(() => kit.failures.length > 0, 'the failure was reported');
    expect(kit.failures).toEqual([{ job: 'test.broken', error: 'disk full' }]);
    const runs = await app.db.getRepository(JobRun).find();
    expect(runs.map((run) => [run.status, run.error])).toEqual(Array(3).fill(['failed', 'disk full']));
  });
});

describe('stopping a worker', () => {
  it('waits for the job that is running', async () => {
    let finished = false;
    let running = false;
    const worker = kit.work({
      handlers: [
        handle(greet, async () => {
          running = true;
          await new Promise((resolve) => setTimeout(resolve, 700));
          finished = true;
        }),
      ],
    });
    await add('slow');
    await until(() => running, 'the job started');
    await worker.close();
    expect(finished).toBe(true);
    expect(await saved()).toEqual([]);
  });
});
