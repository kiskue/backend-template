import { hostname } from 'node:os';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { HealthChecks } from '../api/health.routes.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { AuditReader } from '../modules/audit/audit-reader.js';
import { DigestService } from '../modules/audit/digest.service.js';
import { SecurityAlerts } from '../modules/audit/security-alerts.js';
import { createAuth, type AuthServices } from '../modules/auth/create-auth.js';
import { DocumentsService } from '../modules/documents/documents.service.js'; // sample
import { FilesService } from '../modules/files/files.service.js';
import { VirusScanner } from '../modules/files/virus-scanner.js';
import { AlertService } from '../modules/notifications/alert.service.js';
import { ExpoClient } from '../modules/notifications/expo-client.js';
import { InboxService } from '../modules/notifications/inbox.service.js';
import { createMailer, type Mailer } from '../modules/notifications/mailer.js';
import { NotificationsService } from '../modules/notifications/notifications.service.js';
import { PushService } from '../modules/notifications/push.service.js';
import { PushSettings } from '../modules/notifications/push-settings.service.js';
import { WebhookGuard } from '../modules/notifications/webhook-guard.js';
import { OrdersService } from '../modules/orders/orders.service.js'; // sample
import { createPayments, type PaymentServices } from '../modules/payments/create-payments.js';
import type { Payables } from '../modules/payments/payable.js';
import { ProductsService } from '../modules/products/products.service.js'; // sample
import { DocRenderClient } from '../modules/slides/doc-render-client.js';
import { SlidesService } from '../modules/slides/slides.service.js';
import { PersonalData } from '../modules/users/personal-data.js';
import { UsersService } from '../modules/users/users.service.js';
import type { AppConfig } from '../platform/config/config.js';
import { Backups } from '../platform/db/backup/backups.js';
import { ping } from '../platform/db/data-source.js';
import { Idempotency } from '../platform/http/idempotency.js';
import { UploadReader } from '../platform/http/upload.js';
import type { Fetch } from '../platform/http-client.js';
import { Outbox } from '../platform/jobs/outbox.js';
import { JobQueue } from '../platform/jobs/queue.js';
import { createLogger, type Logger } from '../platform/logging/logger.js';
import { Realtime } from '../platform/realtime/realtime.js';
import { connectRedis } from '../platform/redis.js';
import { RateLimiter } from '../platform/security/rate-limiter.js';
import { createStorage } from '../platform/storage/create-storage.js';
import type { Storage } from '../platform/storage/storage.js';
import { openDatabase } from './database.js';

/** Everything the app is made of. Built once at startup. */
export interface Container extends AuthServices, PaymentServices {
  config: AppConfig;
  logger: Logger;
  db: DataSource;
  redis: Redis;
  jobs: JobQueue;
  outbox: Outbox;
  limiter: RateLimiter;
  audit: AuditService;
  auditReader: AuditReader;
  digests: DigestService;
  securityAlerts: SecurityAlerts;
  alerts: AlertService;
  /** Refuses webhooks with a wrong signature, see `src/api/webhooks.routes.ts`. */
  webhooks: WebhookGuard;
  notifications: NotificationsService;
  inbox: InboxService;
  push: PushService;
  pushSettings: PushSettings;
  realtime: Realtime;
  users: UsersService;
  personalData: PersonalData;
  storage: Storage;
  files: FilesService;
  slides: SlidesService;
  uploads: UploadReader;
  idempotency: Idempotency;
  backups: Backups;
  products: ProductsService; // sample
  orders: OrdersService; // sample
  documents: DocumentsService; // sample
  // New modules go above this line
  checks: HealthChecks;
  /** Tells the API that a worker is alive, and which build it runs. */
  reportWorker(): Promise<void>;
  close(): Promise<void>;
}

/** Parts that tests replace, so nothing leaves the test. */
export interface Replacements {
  logger?: Logger;
  db?: DataSource;
  mailer?: Mailer;
  fetch?: Fetch;
}

/** Each worker writes its build to both. A deploy needs the one on its own server, also when others still run the old. */
const ANY_WORKER = 'worker';
const WORKER_HERE = `worker:${hostname()}`;

export async function createContainer(
  config: AppConfig,
  processName: 'api' | 'worker',
  replace: Replacements = {},
): Promise<Container> {
  const logger =
    replace.logger ??
    createLogger({
      name: `${config.app.name}-${processName}`,
      level: config.app.logLevel,
      base: { env: config.app.env, commit: config.app.commit },
    });
  const db = replace.db ?? (await openDatabase(config, 'app'));
  const [redis, jobs] = await Promise.all([connectRedis(config, logger), JobQueue.connect(config, logger)]);
  const outbox = new Outbox(db, jobs, logger);
  const close = async () => {
    await outbox.settled();
    await jobs.close();
    redis.disconnect();
    if (db !== replace.db) await db.destroy();
  };
  try {
    return await build({ config, logger, db, redis, jobs, outbox, close }, replace);
  } catch (error) {
    // For example when the signing key is missing. An open connection would keep a command running forever.
    await close();
    throw error;
  }
}

type Connections = Pick<Container, 'config' | 'logger' | 'db' | 'redis' | 'jobs' | 'outbox' | 'close'>;

async function build(connections: Connections, replace: Replacements): Promise<Container> {
  const { config, logger, db, redis, outbox } = connections;
  const mailer = replace.mailer ?? createMailer(config);
  const storage = await createStorage(config);
  const { tempFolder, clamAv } = config.storage;
  const limiter = new RateLimiter(redis);
  const alerts = new AlertService(config, redis, mailer, logger);
  const realtime = new Realtime(config, redis, logger);
  const expo = config.push && new ExpoClient({ ...config.push, fetch: replace.fetch });
  const push = new PushService({ db, outbox, alerts, logger, expo });
  const basics = {
    ...connections,
    limiter,
    audit: new AuditService(db),
    alerts,
    webhooks: new WebhookGuard(limiter, alerts, logger),
    notifications: new NotificationsService({ config, outbox, mailer, realtime, push }),
    push,
    inbox: new InboxService(db, realtime),
    realtime,
  };
  const auth = createAuth({ ...basics, fetch: replace.fetch });
  const scanner = clamAv && new VirusScanner(clamAv);
  const files = new FilesService({ ...basics, storage, scanner, tempFolder });
  const docRender = config.docRender && new DocRenderClient({ ...config.docRender, fetch: replace.fetch });
  const slides = new SlidesService({ ...basics, storage, client: docRender });
  const orders = new OrdersService(db, outbox, realtime, basics.notifications); // sample
  const documents = new DocumentsService(db, files, slides); // sample
  /** What can be paid. The name is saved with each payment, so never change it. See docs/payments.md. */
  const payables: Payables = {
    order: orders, // sample
  };
  /** What each part knows about a person. People can ask for a copy, and erasing an account removes it. */
  const personalData = new PersonalData(db, basics.audit, {
    orders: orders.personal, // sample
    documents: documents.personal, // sample
  });
  return {
    ...basics,
    ...auth,
    ...createPayments({ ...basics, payables }),
    pushSettings: new PushSettings(db, auth.sessions),
    storage,
    files,
    slides,
    uploads: new UploadReader(files, tempFolder, logger),
    idempotency: new Idempotency(db),
    backups: new Backups(config),
    products: new ProductsService(db, files), // sample
    orders, // sample
    documents, // sample
    // New modules go above this line
    users: new UsersService({ ...basics, ...auth, personalData }),
    personalData,
    auditReader: new AuditReader(db),
    digests: new DigestService(db, config.secrets.encryption),
    securityAlerts: new SecurityAlerts(db, alerts),
    checks: {
      database: () => ping(db),
      redis: () => redis.ping(),
      async worker() {
        const [here = null, any = null] = await redis.mget(WORKER_HERE, ANY_WORKER);
        return { here, any };
      },
    },
    async reportWorker() {
      for (const key of [WORKER_HERE, ANY_WORKER]) await redis.set(key, config.app.commit, 'EX', 60);
    },
  };
}
