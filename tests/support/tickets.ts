import { randomUUID } from 'node:crypto';
import { Column, type DataSource, Entity } from 'typeorm';
import { defineRoute } from '../../src/api/define-route.js';
import { V1 } from '../../src/api/v1/index.js';
import { paymentSchema, startPaymentBody, toPayment } from '../../src/api/v1/payments.routes.js';
import { createPayments } from '../../src/modules/payments/create-payments.js';
import { FakeProvider } from '../../src/modules/payments/fake-provider.js';
import type { Payable } from '../../src/modules/payments/payable.js';
import { Payment } from '../../src/modules/payments/payment.entity.js';
import { BaseEntity } from '../../src/platform/db/base-entity.js';
import { UUID, wholeNumber } from '../../src/platform/db/columns.js';
import { inTransaction, lockById } from '../../src/platform/db/transaction.js';
import { conflict, notFound } from '../../src/platform/errors.js';
import { idParams } from '../../src/platform/http/validate.js';
import { type Call, createTestApi, type Person } from './api.js';

/** Something to pay for. Payment tests use it, so they keep working when a project deletes the sample orders. */
@Entity('tickets')
export class Ticket extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @Column({ type: 'varchar', length: 10 })
  status!: 'unpaid' | 'paid' | 'cancelled' | 'refunded';

  @Column({ type: 'bigint', unsigned: true, transformer: wholeNumber })
  price!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;
}

const tickets = (db: DataSource): Payable => ({
  async price(id, auth) {
    const ticket = await db.getRepository(Ticket).findOneBy({ id, userId: auth.userId });
    if (!ticket) throw notFound('Ticket');
    if (ticket.status !== 'unpaid') throw conflict('NOT_PAYABLE', `This ticket is ${ticket.status}`);
    return { amount: ticket.price, currency: ticket.currency, description: 'Ticket <1>' };
  },
  async markPaid(tx, id) {
    const ticket = await lockById(tx, Ticket, id);
    if (ticket?.status !== 'unpaid') return ticket?.status === 'cancelled' ? 'not-payable' : 'already-paid';
    await tx.save(Object.assign(ticket, { status: 'paid' }));
    return 'paid';
  },
  async markRefunded(tx, id, { refunded, paid }) {
    const ticket = await lockById(tx, Ticket, id);
    if (ticket) await tx.save(Object.assign(ticket, { status: refunded === paid ? 'refunded' : 'paid' }));
  },
});

const payTicket = defineRoute({
  method: 'post',
  path: '/tickets/:id/payments',
  summary: 'Pay for a ticket',
  tag: 'Test',
  access: 'signed-in',
  idempotent: true,
  params: idParams,
  body: startPaymentBody,
  response: paymentSchema,
  status: 201,
  async handler({ params, body, auth, newId }, { payments }) {
    return { data: toPayment(await payments.start(auth, { ...body, type: 'ticket', id: params.id, newId })) };
  },
});

class OtherProvider extends FakeProvider {
  override readonly name = 'other';
  override readonly title = 'Another way to pay';
}

export type Shown = ReturnType<typeof toPayment>;
export const PRICE = 19_950;

/** A shop that sells tickets, with two payment providers that tests can disturb with `vi.spyOn`. */
export async function createTicketShop() {
  let providers: FakeProvider[] = [];
  const api = await createTestApi(
    {},
    {
      versions: [{ name: 'v1', routes: [...V1.routes, payTicket] }],
      tables: [Ticket],
      replace: ({ redis, db, ...rest }) => {
        providers = [FakeProvider, OtherProvider].map(
          (Provider) => new Provider(redis, Buffer.from('webhook secret'), 'http://localhost:4000'),
        );
        return createPayments({ ...rest, redis, db, payables: { ticket: tickets(db) } }, providers);
      },
    },
  );
  const { db } = api.container;
  const [fake, other] = providers as [FakeProvider, FakeProvider];
  const read = (id: string) => db.getRepository(Payment).findOneByOrFail({ id });

  return {
    ...api,
    fake,
    other,
    async ticket(who: Person, changes: Partial<Ticket> = {}): Promise<string> {
      const ticket = { userId: who.id, status: 'unpaid', price: PRICE, currency: 'PHP', ...changes } as const;
      const { id } = await inTransaction(db, (tx) => tx.save(Object.assign(new Ticket(), ticket)));
      return id;
    },
    statusOf: async (id: string) => (await db.getRepository(Ticket).findOneByOrFail({ id })).status,
    /** How often a ticket became paid or refunded, according to the audit trail. */
    async changesOf(id: string): Promise<unknown[]> {
      const entries = await api.app.history({ entity: 'tickets', entityId: id, action: 'update' });
      return entries.map(({ changes }) => (changes as { status: { new: string } }).status.new);
    },
    read,
    /** Asks to pay. Every call has a new key, unless you give one. */
    start: (as: Call, ticketId: string, { provider = 'fake', key = randomUUID() } = {}) =>
      as('post', `/tickets/${ticketId}/payments`, { provider }).set('Idempotency-Key', key),
    /** Does what the customer does on the provider's page. */
    async payAt(provider: FakeProvider, paymentId: string, wrong: Parameters<FakeProvider['pay']>[1] = {}) {
      const { checkoutId } = await read(paymentId);
      return provider.pay(checkoutId ?? '', wrong);
    },
  };
}

export type TicketShop = Awaited<ReturnType<typeof createTicketShop>>;
export const dataOf = <T = Shown>(res: { body: unknown }): T => (res.body as { data: T }).data;
export const codeOf = (res: { body: unknown }): string => (res.body as { code: string }).code;
