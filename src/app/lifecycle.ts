import { explain } from '../platform/explain.js';
import type { Logger } from '../platform/logging/logger.js';

const STOP_TIMEOUT_MS = 25_000;

/** Stops a process cleanly on restart or deploy: finish running work, then close the connections. */
export function stopCleanly(logger: Logger, stop: () => Promise<void>): void {
  let stopping = false;
  const shutdown = (reason: string, code: number) => {
    if (stopping) return;
    stopping = true;
    logger.info({ reason }, 'Stopping');
    setTimeout(() => {
      logger.error('Work did not finish in time, stopping anyway');
      process.exit(1);
    }, STOP_TIMEOUT_MS).unref();
    stop().then(
      () => process.exit(code),
      (error: unknown) => {
        logger.error({ err: error }, 'Stopping failed');
        process.exit(1);
      },
    );
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => shutdown(signal, 0));
  // PM2 on Windows can't send signals and sends this message instead.
  process.on('message', (message) => {
    if (message === 'shutdown') shutdown('shutdown message', 0);
  });
  // After an unexpected error the process can't be trusted any more. PM2 or Docker starts a new one.
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Unexpected error');
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (error) => {
    logger.fatal({ err: error }, 'Unexpected rejected promise');
    shutdown('unhandledRejection', 1);
  });
}

/** Tells PM2 that this process can take over from the old one. */
export const reportReady = (): void => {
  process.send?.('ready');
};

/** Shows why a process could not start. */
export function failToStart(error: unknown): never {
  process.stderr.write(`\n${explain(error)}\n\n`);
  process.exit(1);
}
