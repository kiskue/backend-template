import { LessThan } from 'typeorm';
import { withDatabase } from '../app/database.js';
import { purgeTrash } from '../platform/db/schema/trash.js';
import { JobRun } from '../platform/jobs/job-run.entity.js';
import { KEEP_FAILED_DAYS, OutboxMessage } from '../platform/jobs/outbox-message.entity.js';
import { schedule } from './define.js';

const KEEP_RUNS_DAYS = 90;
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

export const cleanupSchedules = [
  schedule('cleanup.logins', { cron: '20 2 * * *' }, async ({ sessions, links, users }) => ({
    sessions: await sessions.removeOld(),
    links: await links.removeOld(),
    erasedAccounts: await users.eraseLeftovers(),
  })),

  schedule('cleanup.notifications', { cron: '22 2 * * *' }, async ({ inbox, pushSettings }) => ({
    entries: await inbox.removeOld(),
    phones: await pushSettings.removeOld(),
  })),

  schedule('cleanup.slides', { cron: '25 2 * * *' }, async ({ slides }) => ({ removed: await slides.removeOld() })),

  schedule('cleanup.job-history', { cron: '30 2 * * *' }, async ({ db }) => {
    const runs = await db.getRepository(JobRun).delete({ startedAt: LessThan(daysAgo(KEEP_RUNS_DAYS)) });
    const failed = await db.getRepository(OutboxMessage).delete({ failedAt: LessThan(daysAgo(KEEP_FAILED_DAYS)) });
    return { runs: runs.affected, failedJobs: failed.affected };
  }),

  // Tables and columns that db:sync or db:migrate deleted are kept for a while first.
  schedule('cleanup.trash', { cron: '45 2 * * *' }, ({ config }) =>
    withDatabase(config, 'maintenance', async (db) => ({ deleted: await purgeTrash(db, config, new Date()) })),
  ),
];
