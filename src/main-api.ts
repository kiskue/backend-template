import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { type Container, createContainer } from './app/container.js';
import { createHttpApp } from './app/http-app.js';
import { failToStart, reportReady, stopCleanly } from './app/lifecycle.js';
import { API_VERSIONS } from './api/versions.js';
import { Monitor, type Watch } from './modules/notifications/monitor.js';
import { loadConfig } from './platform/config/config.js';
import { loadEnvFile } from './platform/config/env-file.js';
import { clockDifference } from './platform/db/data-source.js';
import { RealtimeServer } from './platform/realtime/realtime-server.js';
import { freeSpace, GIGABYTE } from './platform/storage/disk-space.js';

async function start(): Promise<void> {
  loadEnvFile();
  const config = loadConfig(process.env);
  const container = await createContainer(config, 'api');
  const { logger } = container;
  const publicKeys = () => container.keys.jwks();
  const parts = { ...container, services: container, versions: API_VERSIONS };
  const app = createHttpApp({ ...parts, publicKeys });
  const server = createServer(app);
  // Longer than nginx keeps idle connections (60 s), so nginx never reuses one that just closed.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  // Long enough to send the largest file over a slow connection.
  server.requestTimeout = 300_000;

  const realtime = config.app.realtime ? new RealtimeServer({ ...parts, app, server }) : undefined;

  const monitor = new Monitor(watches(container), container.alerts);
  if (config.deployed) void monitor.run();

  stopCleanly(logger, async () => {
    monitor.stop();
    await realtime?.close();
    await new Promise((resolve) => server.close(resolve));
    // With several processes, one shared listener hands out connections. This gives it time to take back
    // the ones it was just handing to this process. Without it, a few requests hang on every deploy.
    await wait(1000);
    await container.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(config.app.port, config.app.host, resolve);
  });
  logger.info({ url: config.app.publicUrl, env: config.app.env }, 'API is running');
  reportReady();
}

const MINUTE = 60_000;

/** The worker can't report that it is down itself, and neither can it send email without Redis. */
const watches = ({ checks, config, db }: Container): Watch[] => [
  {
    kind: 'database.down',
    problem: 'MySQL is not reachable',
    afterMs: MINUTE,
    works: () => answers(checks.database()),
  },
  { kind: 'redis.down', problem: 'Redis is not reachable', afterMs: MINUTE, works: () => answers(checks.redis()) },
  {
    kind: 'worker.down',
    problem: 'The worker is not running',
    afterMs: 3 * MINUTE,
    works: async () => (await checks.worker()).any !== null,
  },
  {
    // Logins, codes from authenticator apps and the history all depend on the right time.
    kind: 'clock.wrong',
    problem: 'This server and MySQL show different times',
    afterMs: MINUTE,
    // Without MySQL there is nothing to compare, and the first watch already reports that.
    works: async () => (await clockDifference(db).catch(() => 0)) < 5000,
  },
  {
    // A full disk stops MySQL and backups. Uploads already stop at 2 GB, see UploadReader.
    kind: 'disk.full',
    problem: 'This server has less than 5 GB of free disk space',
    afterMs: MINUTE,
    works: async () => (await freeSpace(config.storage.tempFolder)) > 5 * GIGABYTE,
  },
];

const answers = (check: Promise<unknown>) => check.then(() => true);

start().catch(failToStart);
