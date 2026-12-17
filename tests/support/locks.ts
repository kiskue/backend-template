import type { Connection } from 'mysql2/promise';
import { until } from './jobs.js';

/** MySQL only updates its list of transactions when nobody has looked at it for 100 ms. */
const LIST_UPDATES_MS = 150;

/**
 * Shows what happens when two things arrive at the same moment. Holds a lock on one record, starts `work`, waits
 * until it stands in line for that record, and only then saves `change`.
 */
export async function whileItWaits<T>(
  admin: Connection,
  table: string,
  id: string,
  work: () => PromiseLike<T>,
  change: () => Promise<unknown>,
): Promise<T> {
  const waiting = async () => {
    const [rows] = await admin.query(
      `SELECT COUNT(*) AS count FROM information_schema.innodb_trx AS trx
       JOIN information_schema.processlist AS process ON process.id = trx.trx_mysql_thread_id
       WHERE trx.trx_state = 'LOCK WAIT' AND process.db = DATABASE()`,
    );
    return Number((rows as { count: number }[])[0]?.count) > 0;
  };
  await admin.query('START TRANSACTION');
  try {
    await admin.query('SELECT id FROM ?? WHERE id = ? FOR UPDATE', [table, id]);
    const result = Promise.resolve(work());
    await until(waiting, 'the other one waits for this record', 10_000, LIST_UPDATES_MS);
    await change();
    await admin.query('COMMIT');
    return await result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}
