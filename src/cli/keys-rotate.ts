import { parseArgs } from 'node:util';
import { withDatabase } from '../app/database.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { listKeys, rotateKeys } from '../modules/auth/keys.js';
import { print, runCommand } from '../platform/cli/run.js';
import { encryptAgain } from '../platform/db/encrypt-again.js';

const HELP = `Replaces keys. Without --data it is the key that signs logins, and nobody is signed out.

  npm run keys:rotate                  add a new key; it is used after 5 minutes
  npm run keys:rotate -- --leaked      somebody else has the key: delete all old ones now
  npm run keys:rotate -- --if-missing  only when there is no key yet
  npm run keys:rotate -- --data        encrypt all secret columns again with the first key in
                                       DATA_ENCRYPTION_KEYS, see docs/runbooks/leaked-key.md

Old keys are deleted by the next run that is more than an hour later.
With several servers, copy the folder to all of them within 4 minutes.`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', default: false },
      leaked: { type: 'boolean', default: false },
      'if-missing': { type: 'boolean', default: false },
      data: { type: 'boolean', default: false },
    },
  });
  if (values.help) return print(HELP);
  if (values.data) {
    const changed = await withDatabase(config, 'app', async (db) => {
      const counts = await encryptAgain(db, config.secrets.encryption);
      await new AuditService(db).record({ action: 'data-key.replaced', details: counts });
      return counts;
    });
    for (const [column, values] of Object.entries(changed)) print(`${column}: ${values} encrypted again`);
    return print(`Everything uses the key "${config.secrets.encryption.activeId}" now`);
  }
  const { keysDir } = config.auth;
  const isFirst = listKeys(keysDir).length === 0;
  if (values['if-missing'] && !isFirst) return;
  const { added, removed } = await rotateKeys(keysDir, { removeAll: values.leaked });
  print(`New key ${added} in ${keysDir}`);
  for (const id of removed) print(`Deleted ${id}`);
  if (values.leaked) print('Now restart the API, so it forgets the old key at once');
  // A new server makes its first key before it has a database.
  if (isFirst) return;
  const details = { added, removed, leaked: values.leaked };
  await withDatabase(config, 'app', (db) => new AuditService(db).record({ action: 'signing-key.replaced', details }));
});
