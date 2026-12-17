import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { beforeAll, describe, expect, it } from 'vitest';
import { ENTITIES } from '../../../src/app/entities.js';
import { type EntityClass, notAuditedReason, sensitivityOf } from '../../../src/platform/db/policy.js';

/** Column names that nearly always hold something that must never be shown. */
const SECRET_NAME =
  /pass(word|phrase|code)|secret|token|otp|\bpin\b|pin$|cvv|cvc|card(number|no)|apikey|privatekey|hash$|salt$/i;
/** Column names that nearly always describe a person. */
const PERSONAL_NAME = /email|phone|mobile|birth|address|(first|last|full|middle)name|^ip$|useragent/i;
/** Columns whose name looks like one of the above but isn't. Say why. */
const FINE: Record<string, string> = {
  'audit_digests.entriesHash': 'a fingerprint of masked rows',
  'audit_logs.ip': 'needed to investigate an incident, and deleted with the entry',
  'audit_logs.userAgent': 'needed to investigate an incident, and deleted with the entry',
};

const db = new DataSource({ type: 'mysql', entities: ENTITIES });
beforeAll(() => (db as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas());

const each = (check: (table: string, entity: EntityClass) => void) => {
  expect(db.entityMetadatas.length).toBe(ENTITIES.length);
  for (const metadata of db.entityMetadatas) check(metadata.tableName, metadata.target as EntityClass);
};

describe('tables', () => {
  it('mark every secret and personal column [ISO 8.11]', () => {
    const unmarked: string[] = [];
    for (const { tableName, target, columns } of db.entityMetadatas) {
      for (const { propertyName } of columns) {
        const name = `${tableName}.${propertyName}`;
        const kind = sensitivityOf(target as EntityClass, propertyName);
        if (FINE[name] || kind === 'secret') continue;
        if (SECRET_NAME.test(propertyName)) unmarked.push(`${name} needs @Secret()`);
        else if (PERSONAL_NAME.test(propertyName) && kind !== 'personal') unmarked.push(`${name} needs @Personal()`);
      }
    }
    expect(unmarked).toEqual([]);
  });

  it('are audited, or say why not [ISO 8.15]', () => {
    each((table, entity) => {
      const reason = notAuditedReason(entity);
      if (reason !== undefined) expect(reason.length, table).toBeGreaterThan(10);
    });
  });

  it('never let the database delete or change rows by itself, because the audit trail would miss it', () => {
    for (const { tableName, foreignKeys, relations } of db.entityMetadatas) {
      for (const { onDelete, onUpdate, columnNames } of foreignKeys) {
        const name = `${tableName}.${columnNames.join()}`;
        expect([undefined, 'NO ACTION', 'RESTRICT'], name).toContain(onDelete);
        expect([undefined, 'NO ACTION', 'RESTRICT'], name).toContain(onUpdate);
      }
      expect(
        relations.filter((relation) => relation.isManyToMany).map((relation) => relation.propertyName),
        tableName,
      ).toEqual([]);
    }
  });

  it('have snake_case plural names', () => {
    each((table) => expect(table).toMatch(/^[a-z]+(_[a-z]+)*s$/));
  });
});
