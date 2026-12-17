import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Container, createContainer, type Replacements } from '../../src/app/container.js';
import type { Email } from '../../src/modules/notifications/mailer.js';
import type { EntityClass } from '../../src/platform/db/policy.js';
import { type AppDatabase, createAppDatabase } from './app-database.js';
import { silent } from './jobs.js';

export interface TestContainer {
  app: AppDatabase;
  container: Container;
  /** Every email that would have been sent, oldest first. */
  emails: (Email & { to: string })[];
  stop(): Promise<void>;
}

/** The whole app on the test servers. Only email is replaced, and what `parts` has. */
export async function createTestContainer(
  env: Record<string, string> = {},
  extra: EntityClass[] = [],
  parts: Pick<Replacements, 'fetch' | 'logger'> = {},
): Promise<TestContainer> {
  // With a dot, because servers often keep data in a folder such as /home/app/.data
  const folder = await mkdtemp(join(tmpdir(), '.files-'));
  const settings = { APP_TITLE: 'Test Shop', ALERT_EMAIL: 'ops@company.test', STORAGE_DIR: folder, ...env };
  const app = await createAppDatabase(extra, settings);
  const emails: TestContainer['emails'] = [];
  const mailer = { send: (to: string, email: Email) => Promise.resolve(void emails.push({ to, ...email })) };
  const container = await createContainer(app.config, 'api', { db: app.db, logger: silent, mailer, ...parts });
  return {
    app,
    container,
    emails,
    async stop() {
      await container.close();
      await app.drop();
      await rm(folder, { recursive: true, force: true });
    },
  };
}
