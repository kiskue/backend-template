import { parseArgs } from 'node:util';
import { IsNull, Not } from 'typeorm';
import { createContainer } from '../app/container.js';
import { SCHEDULES } from '../jobs/index.js';
import { print, runCommand } from '../platform/cli/run.js';
import { SchemaError } from '../platform/db/schema/migrations.js';
import { OutboxMessage } from '../platform/jobs/outbox-message.entity.js';

const HELP = `Shows jobs that failed for good, and runs jobs again.

  npm run jobs                          list failed jobs
  npm run jobs -- --retry <id>          run one again ("all" for every failed job)
  npm run jobs -- --run audit.digest    run a scheduled job now

Scheduled jobs: ${SCHEDULES.map((schedule) => schedule.name).join(', ')}`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: { help: { type: 'boolean', default: false }, retry: { type: 'string' }, run: { type: 'string' } },
  });
  if (values.help) return print(HELP);
  const container = await createContainer(config, 'worker');
  const messages = container.db.getRepository(OutboxMessage);
  const failed = { failedAt: Not(IsNull()) };
  try {
    if (values.run) {
      const schedule = SCHEDULES.find(({ name }) => name === values.run);
      if (!schedule) throw new SchemaError(`There is no scheduled job "${values.run}".\n\n${HELP}`);
      const context = { logger: container.logger, attempt: 1, signal: new AbortController().signal };
      await container.audit.record({ action: 'jobs.started-by-hand', details: { run: values.run } });
      return print(JSON.stringify((await schedule.run(container, context)) ?? 'Done'));
    }
    if (values.retry) {
      const which = values.retry === 'all' ? failed : { ...failed, id: values.retry };
      const { affected } = await messages.update(which, { failedAt: null, error: null, queuedAt: null });
      const details = { retry: values.retry, jobs: affected ?? 0 };
      await container.audit.record({ action: 'jobs.started-by-hand', details });
      return print(`${affected ?? 0} job(s) will run again within a few seconds`);
    }
    const list = await messages.find({ where: failed, order: { failedAt: 'DESC' }, take: 50 });
    if (list.length === 0) return print('No failed jobs');
    for (const { id, type, failedAt, error } of list) print(`${failedAt?.toISOString()}  ${id}  ${type}\n  ${error}`);
  } finally {
    await container.close();
  }
});
