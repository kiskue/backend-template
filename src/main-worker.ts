import { createContainer } from './app/container.js';
import { failToStart, reportReady, stopCleanly } from './app/lifecycle.js';
import { HANDLERS, SCHEDULES } from './jobs/index.js';
import { loadConfig } from './platform/config/config.js';
import { loadEnvFile } from './platform/config/env-file.js';
import { JobWorker } from './platform/jobs/worker.js';

async function start(): Promise<void> {
  loadEnvFile();
  const config = loadConfig(process.env);
  const container = await createContainer(config, 'worker');
  const { logger, alerts } = container;
  const worker = new JobWorker({
    ...container,
    services: container,
    handlers: HANDLERS,
    schedules: SCHEDULES,
    onFailure: ({ job, error }) => alerts.raise(`job.failed:${job}`, `The job "${job}" failed`, { error }),
    onTick: () => container.reportWorker(),
  });
  stopCleanly(logger, async () => {
    await worker.close();
    await container.close();
  });
  logger.info({ env: config.app.env, schedules: SCHEDULES.length }, 'Worker is running');
  reportReady();
}

start().catch(failToStart);
