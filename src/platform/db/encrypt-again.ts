import type { DataSource } from 'typeorm';
import { decrypt, encrypt, type Keyring } from '../crypto.js';
import { encryptedName } from './columns.js';

/**
 * Encrypts every value again that still uses an older key. The app can keep running. Returns how many values
 * changed in each column. The data itself stays the same, so this is not in the audit trail of each record.
 */
export async function encryptAgain(db: DataSource, keys: Keyring, batch = 500): Promise<Record<string, number>> {
  const start = `v1.${keys.activeId}.`;
  const counts: Record<string, number> = {};
  for (const { tableName, columns, updateDateColumn } of db.entityMetadatas) {
    for (const { databaseName, transformer } of columns) {
      const name = encryptedName(transformer);
      if (!name) continue;
      const column = `\`${databaseName}\``;
      const find = `SELECT id, ${column} AS value FROM \`${tableName}\`
        WHERE id > ? AND ${column} IS NOT NULL AND LEFT(${column}, ${start.length}) <> ? ORDER BY id LIMIT ${batch}`;
      // Only if it is still the same value. Otherwise the app just saved a new one, with the new key.
      const change = `UPDATE \`${tableName}\` SET ${column} = ?
        ${updateDateColumn ? `, \`${updateDateColumn.databaseName}\` = \`${updateDateColumn.databaseName}\`` : ''}
        WHERE id = ? AND ${column} = ?`;
      counts[name] = 0;
      for (let after = ''; ;) {
        const rows = await db.query<{ id: string; value: string }[]>(find, [after, start]);
        for (const { id, value } of rows) {
          await db.query(change, [encrypt(decrypt(value, keys, name), keys, name), id, value]);
          counts[name] += 1;
          after = id;
        }
        if (rows.length < batch) break;
      }
    }
  }
  return counts;
}
