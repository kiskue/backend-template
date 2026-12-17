import { openDatabase } from '../app/database.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { DigestService } from '../modules/audit/digest.service.js';
import { print, runCommand } from '../platform/cli/run.js';

/** A digest is made every hour, so entries waiting longer than this mean the worker isn't running. */
const LATE_MS = 3 * 3_600_000;

await runCommand(async (config) => {
  const db = await openDatabase(config, 'app');
  try {
    const report = await new DigestService(db, config.secrets.encryption).verify();
    const { digests, entries, expired, waiting, oldestWaiting, last, problem } = report;
    await new AuditService(db).record({ action: 'audit.verified', details: { ...report } });
    if (problem) {
      print(`The audit trail was changed after it was written.\n${problem}`);
      print('Keep the database as it is and follow docs/runbooks/audit-tampering.md');
      return 1;
    }
    print(`The audit trail is intact: ${entries} entries in ${digests} digests, ${expired} of them expired`);
    if (last) print(`Last digest: ${last.digest} ${last.signature}`);
    print('Compare it with the last "Audit digest" line in the logs, which shows if the newest ones were removed');
    if (waiting > 0) print(`${waiting} newer entries are waiting for the next digest`);
    if (oldestWaiting && Date.now() - oldestWaiting.getTime() > LATE_MS) {
      print(`They have waited since ${oldestWaiting.toISOString()}. Is the worker running?`);
      return 1;
    }
  } finally {
    await db.destroy();
  }
});
