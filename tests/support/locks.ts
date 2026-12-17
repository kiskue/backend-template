import type { Connection } from 'mysql2/promise';
import { until } from './jobs.js';

/** In MySQL's report, a transaction that stands in line for a record, and the table of that record. */
const WAITS_FOR =
  /TRX HAS BEEN WAITING \d+ SEC FOR THIS LOCK TO BE GRANTED:\s+RECORD LOCKS [^\n]* of table (`[^`]+`\.`[^`]+`)/g;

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
  const [names] = await admin.query('SELECT DATABASE() AS name');
  const ours = `\`${(names as { name: string }[])[0]?.name}\`.\`${table}\``;
  // Not information_schema.innodb_trx: MySQL renews that list only when nobody looked at it for 100 ms, so it can
  // still show a wait that has just ended. This report is made at the moment it is asked for.
  const waiting = async () => {
    const [rows] = await admin.query('SHOW ENGINE INNODB STATUS');
    const report = (rows as { Status: string }[])[0]?.Status ?? '';
    return [...report.matchAll(WAITS_FOR)].some(([, where]) => where === ours);
  };
  await admin.query('START TRANSACTION');
  try {
    await admin.query('SELECT id FROM ?? WHERE id = ? FOR UPDATE', [table, id]);
    const result = Promise.resolve(work());
    await until(waiting, 'the other one waits for this record');
    await change();
    await admin.query('COMMIT');
    return await result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}
