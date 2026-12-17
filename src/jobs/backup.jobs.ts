import { LessThan, MoreThan } from 'typeorm';
import type { Container } from '../app/container.js';
import { HOUR } from '../platform/jobs/define.js';
import { JobRun } from '../platform/jobs/job-run.entity.js';
import { freeSpace, GIGABYTE } from '../platform/storage/disk-space.js';
import { schedule } from './define.js';

/** A larger one takes too long to load every month. */
const MOST_MEGABYTES = 5000;
const MEGABYTE = 2 ** 20;

/** Why a backup can't be loaded next to the real database, if that is so. */
async function reasonNotToTest({ backups, config }: Pick<Container, 'backups' | 'config'>): Promise<string | null> {
  const { megabytes, folder } = await backups.databaseSize();
  if (megabytes > MOST_MEGABYTES) return 'The database is too large to test its backup by itself';
  if (!config.db.sameMachine) return null;
  // MySQL may keep its files on a disk that we can't see, for example inside a container.
  const free = await freeSpace(folder).catch(() => freeSpace(config.storage.tempFolder));
  // One time for the copy and one time for the binary log, which MySQL keeps for a month.
  const enough = free > 2 * megabytes * MEGABYTE + 5 * GIGABYTE;
  return enough ? null : 'There is not enough free disk space to test the backup';
}

export const backupSchedules = [
  schedule('backup.create', { cron: '30 1 * * *' }, async ({ backups, config }, { signal }) => {
    if (!config.backup.automatic) return { off: true };
    const saved = await backups.create({ signal });
    return { ...saved, removed: await backups.removeOld() };
  }),

  // On the first day of each month. A backup that nobody ever tried may not work.
  schedule('backup.test', { cron: '0 4 1 * *' }, async ({ alerts, backups, config }) => {
    if (!config.backup.automatic) return { off: true };
    const newest = (await backups.list()).at(-1);
    const reason = await reasonNotToTest({ backups, config });
    if (!newest || reason) {
      const why = reason ?? 'This server has no backup to test';
      await alerts.raise('backup.test-by-hand', why, {
        next: 'Test one by hand, see docs/runbooks/restore-backup.md',
      });
      return { notTested: why };
    }
    const { problems, ...found } = await backups.test(newest.path);
    if (problems.length > 0) throw new Error(problems.join('. '));
    return found;
  }),

  schedule('backup.check', { cron: '0 9 * * *' }, async ({ alerts, config, db }) => {
    if (!config.backup.automatic) return { off: true };
    const runs = db.getRepository(JobRun);
    const limit = new Date(Date.now() - 26 * HOUR);
    const isNew = !(await runs.existsBy({ startedAt: LessThan(limit) }));
    const recent = await runs.existsBy({ name: 'backup.create', status: 'done', startedAt: MoreThan(limit) });
    if (!recent && !isNew) {
      await alerts.raise('backup.missing', 'The database was not backed up for more than a day', {
        next: 'Run "node dist/cli/db-backup.js" on the server and look at what it says',
      });
    }
    return { recent };
  }),
];
