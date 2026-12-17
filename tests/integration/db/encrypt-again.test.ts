import { afterAll, beforeAll, expect, it } from 'vitest';
import { newUser, User } from '../../../src/modules/users/user.entity.js';
import { useEncryptionKeys } from '../../../src/platform/db/columns.js';
import { encryptAgain } from '../../../src/platform/db/encrypt-again.js';
import { inTransaction } from '../../../src/platform/db/transaction.js';
import { type AppDatabase, createAppDatabase } from '../../support/app-database.js';

let app: AppDatabase;
beforeAll(async () => {
  app = await createAppDatabase();
});
afterAll(() => app.drop());

it('a new data key replaces the old one in every encrypted column [ISO 8.24]', async () => {
  const { db, admin } = app;
  const { encryption: old } = app.config.secrets;
  const secrets = [null, 'secret 1', 'secret 2', 'secret 3', 'secret 4', 'secret 5'];
  await inTransaction(db, (tx) =>
    tx.save(secrets.map((mfaSecret, index) => newUser({ email: `u${index}@shop.test`, name: 'U', mfaSecret }))),
  );
  const raw = async () => {
    const [rows] = await admin.query('SELECT mfaSecret, updatedAt FROM users ORDER BY email');
    return rows as { mfaSecret: string | null; updatedAt: Date }[];
  };
  const before = await raw();
  expect(before[1]?.mfaSecret).toMatch(/^v1\.k1\./);

  const both = { activeId: 'k2', keys: new Map([...old.keys, ['k2', Buffer.alloc(32, 9)]]) };
  useEncryptionKeys(both);
  const counts = await encryptAgain(db, both, 2);
  expect(counts).toMatchObject({ 'users.mfaSecret': 5, 'idempotency_keys.answer': 0, 'outbox_messages.payload': 0 });
  const after = await raw();
  expect(after.filter(({ mfaSecret }) => mfaSecret?.startsWith('v1.k2.'))).toHaveLength(5);
  expect(after.map(({ updatedAt }) => updatedAt)).toEqual(before.map(({ updatedAt }) => updatedAt));
  expect(await encryptAgain(db, both)).toMatchObject({ 'users.mfaSecret': 0 });

  // From now on the old key isn't needed any more.
  useEncryptionKeys({ activeId: 'k2', keys: new Map([['k2', Buffer.alloc(32, 9)]]) });
  const users = await db.getRepository(User).find({ order: { email: 'ASC' } });
  expect(users.map(({ mfaSecret }) => mfaSecret)).toEqual(secrets);
  useEncryptionKeys(old);
});
