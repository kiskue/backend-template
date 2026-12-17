import { withDatabase } from '../app/database.js';
import { MINUTE } from '../platform/jobs/define.js';
import { JobRun } from '../platform/jobs/job-run.entity.js';
import { schedule } from './define.js';

export const auditSchedules = [
  schedule('audit.digest', { cron: '5 * * * *' }, async ({ digests, logger }) => {
    const sealed = await digests.seal();
    // Logs are kept somewhere else, so they show if somebody removes the newest digests from the database.
    for (const { id, signature } of sealed) logger.info(`Audit digest ${id} ${signature}`);
    return { digests: sealed.length, entries: sealed.reduce((sum, digest) => sum + digest.entries, 0) };
  }),

  schedule('audit.security-alerts', { every: 5 * MINUTE }, async ({ db, securityAlerts }) => {
    const where = { name: 'audit.security-alerts', status: 'done' } as const;
    const last = await db.getRepository(JobRun).findOne({ where, order: { startedAt: 'DESC' } });
    const seen = last?.details?.seen;
    return { seen: await securityAlerts.check(typeof seen === 'string' ? new Date(seen) : null) };
  }),

  schedule('audit.retention', { cron: '15 2 * * *' }, ({ config, digests }) =>
    withDatabase(config, 'maintenance', (db) => digests.removeExpired(db, config.retention.auditDays)),
  ),
];
