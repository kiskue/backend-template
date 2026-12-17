import { randomUUIDv7 } from 'node:crypto';
import { Column, Entity } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../src/modules/audit/audit.service.js';
import { runWithContext } from '../../../src/platform/context.js';
import { BaseEntity } from '../../../src/platform/db/base-entity.js';
import { encrypted } from '../../../src/platform/db/columns.js';
import { NotAudited, Personal, Secret } from '../../../src/platform/db/policy.js';
import { inTransaction, removeMany, updateMany } from '../../../src/platform/db/transaction.js';
import { type AppDatabase, createAppDatabase } from '../../support/app-database.js';

@Entity('customers')
class Customer extends BaseEntity {
  @Personal()
  @Column({ type: 'varchar', length: 100 })
  email!: string;

  @Secret()
  @Column({ type: 'varchar', length: 300, nullable: true, transformer: encrypted('customers.pin') })
  pin!: string | null;

  @Column({ type: 'int', default: 0 })
  credit!: number;

  @Column({ type: 'json', nullable: true })
  tags!: string[] | null;
}

@Entity('counters')
@NotAudited('Technical, for this test')
class Counter extends BaseEntity {
  @Column({ type: 'int', default: 0 })
  value!: number;
}

let app: AppDatabase;
beforeAll(async () => {
  app = await createAppDatabase([Customer, Counter]);
});
afterAll(() => app.drop());

const customers = () => app.db.getRepository(Customer);
const add = (changes: Partial<Customer> = {}) =>
  customers().save(Object.assign(new Customer(), { email: 'juan@gmail.com', pin: '4821', credit: 5, ...changes }));
const actions = async (id: string) => (await app.history({ entityId: id })).map((row) => row.action);

describe('audit trail [ISO 8.15]', () => {
  it('records who changed what, with old and new values', async () => {
    const userId = randomUUIDv7();
    const requestId = randomUUIDv7();
    const context = {
      requestId,
      actor: { type: 'user', id: userId },
      ip: '203.0.113.9',
      userAgent: 'app/1',
      apiVersion: 'v1',
    } as const;
    const customer = await runWithContext(context, async () => {
      const saved = await add();
      saved.credit = 7;
      await customers().save(saved);
      const copy = { ...saved };
      await customers().remove(saved);
      return copy;
    });
    const [created, updated, deleted] = await app.history({ entityId: customer.id });
    expect(created).toMatchObject({
      action: 'create',
      entity: 'customers',
      actorType: 'user',
      actorId: userId,
      requestId,
      ip: '203.0.113.9',
      userAgent: 'app/1',
      apiVersion: 'v1',
      changes: { email: { new: 'j***@gmail.com' }, pin: { new: '[secret]' }, credit: { new: 5 } },
    });
    expect(updated).toMatchObject({ action: 'update', changes: { credit: { old: 5, new: 7 } } });
    expect(Object.keys(updated?.changes ?? {})).toEqual(['credit']);
    expect(deleted).toMatchObject({
      action: 'delete',
      changes: { credit: { old: 7 }, email: { old: 'j***@gmail.com' } },
    });
    expect(Math.abs((created?.occurredAt.getTime() ?? 0) - Date.now())).toBeLessThan(5000);
  });

  it('never stores a secret or a full personal value [ISO 8.11]', async () => {
    const customer = await add();
    customer.pin = '9999';
    customer.email = 'maria.santos@gmail.com';
    await customers().save(customer);
    const text = JSON.stringify(await app.history({ entityId: customer.id }));
    for (const value of ['4821', '9999', 'juan@', 'maria.santos']) expect(text).not.toContain(value);
    expect(text).toContain('"pin":{"new":"[secret]","old":"[secret]"}');
  });

  it('records nothing when nothing changed or the change was rolled back', async () => {
    const customer = await add({ tags: ['a', 'b'] });
    await customers().save({ ...customer });
    const loaded = await customers().findOneByOrFail({ id: customer.id });
    await customers().save(loaded);
    await expect(
      inTransaction(app.db, async (tx) => {
        await tx.save(Object.assign(loaded, { credit: 100 }));
        throw new Error('payment failed');
      }),
    ).rejects.toThrow('payment failed');
    expect(await actions(customer.id)).toEqual(['create']);
  });

  it('records a save that only contains some fields correctly', async () => {
    const customer = await add();
    await customers().save({ id: customer.id, credit: 50 });
    expect((await app.history({ entityId: customer.id }))[1]?.changes).toEqual({ credit: { old: 5, new: 50 } });
  });

  it('writes one line per record for changes to many records', async () => {
    const [a, b] = [await add({ credit: 77 }), await add({ credit: 77 })];
    await inTransaction(app.db, (tx) => updateMany(tx, Customer, { credit: 77 }, { credit: 78 }));
    await inTransaction(app.db, (tx) => removeMany(tx, Customer, { credit: 78 }));
    for (const { id } of [a, b]) expect(await actions(id)).toEqual(['create', 'update', 'delete']);
  });
});

describe('changes that could not be recorded do not happen', () => {
  it.each([
    ['repository.update()', (id: string) => customers().update(id, { credit: 1 })],
    ['repository.delete()', (id: string) => customers().delete(id)],
    ['repository.increment()', (id: string) => customers().increment({ id }, 'credit', 1)],
    [
      'a query builder update',
      (id: string) => customers().createQueryBuilder().update().set({ credit: 1 }).where({ id }).execute(),
    ],
    ['a query builder delete', (id: string) => customers().createQueryBuilder().delete().where({ id }).execute()],
    ['insert() without a transaction', () => customers().insert({ id: randomUUIDv7(), email: 'x@y.z' })],
  ])('refuses %s', async (_name, change) => {
    const customer = await add();
    const before = await customers().count();
    await expect(change(customer.id)).rejects.toMatchObject({ code: 'UNAUDITED_WRITE' });
    expect((await customers().findOneByOrFail({ id: customer.id })).credit).toBe(5);
    expect(await customers().count()).toBe(before);
  });

  it('leaves technical tables alone', async () => {
    const { id } = await app.db.getRepository(Counter).save(new Counter());
    await app.db.getRepository(Counter).increment({ id }, 'value', 2);
    expect(await app.history({ entityId: id })).toEqual([]);
  });
});

describe('the history is protected [ISO 5.33]', () => {
  it('cannot be changed or deleted with the login of the app', async () => {
    const table = `${app.config.db.auditName}.audit_logs`;
    for (const sql of [
      `UPDATE ${table} SET actorId = 'x'`,
      `DELETE FROM ${table}`,
      `TRUNCATE ${table}`,
      `DROP TABLE ${table}`,
    ]) {
      await expect(app.db.query(sql), sql).rejects.toThrow(/denied/);
    }
  });

  it('also takes events, without credentials in the details', async () => {
    const audit = new AuditService(app.db);
    const entityId = randomUUIDv7();
    await audit.record({
      action: 'login.failed',
      entity: 'users',
      entityId,
      details: { reason: 'wrong password', password: 'LEAK' },
    });
    const [event] = await app.history({ entityId });
    expect(event).toMatchObject({ action: 'login.failed', actorType: 'system', details: { reason: 'wrong password' } });
    expect(JSON.stringify(event)).not.toContain('LEAK');
  });
});
