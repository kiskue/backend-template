import { type DataSource, LessThan, Not } from 'typeorm';
import { z } from 'zod';
import { claimed } from '../../platform/db/claim.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { conflict } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import { DAY, defineJob, HOUR, MINUTE } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Logger } from '../../platform/logging/logger.js';
import { formatMoney } from '../../platform/money.js';
import type { AlertService } from '../notifications/alert.service.js';
import { BATCH, forEachProvider } from './follow-up.js';
import type { Payables } from './payable.js';
import { Payment, Refund } from './payment.entity.js';
import { lockPayment } from './payments.service.js';
import { type PaymentProvider, PaymentRefused, type ProviderRefund, type RefundRequest } from './provider.js';
import { ask, lookUp, type Providers } from './providers.js';

export const sendRefund = defineJob('payments.refund', z.strictObject({ id: z.uuid() }));
export const reportFailedRefund = defineJob(
  'payments.report-refund',
  z.strictObject({ id: z.uuid(), unsure: z.boolean() }),
);

/** Providers forget an idempotency key after a day. Later than this, sending again could pay twice. */
const REPEAT_MS = 23 * HOUR;

export interface RefundsParts {
  db: DataSource;
  logger: Logger;
  outbox: Outbox;
  alerts: AlertService;
  providers: Providers;
  payables: Payables;
}

/** Money back to the customer. Saved first, then sent by the worker, which keeps trying until there is an answer. */
export class RefundsService {
  constructor(private readonly parts: RefundsParts) {}

  start(
    auth: AuthContext,
    { paymentId, amount, reason, newId }: { paymentId: string; amount: number; reason: string; newId: string },
  ): Promise<Refund> {
    const { db, outbox } = this.parts;
    return inTransaction(db, async (tx) => {
      // Refunds of one payment take turns here, so together they can't exceed it.
      const payment = await lockPayment(tx, paymentId);
      const known = await tx.findOneBy(Refund, { id: newId });
      if (known) return known;
      if (payment.status !== 'paid') throw conflict('NOT_PAID', 'This payment has not been paid');
      const others = await tx.findBy(Refund, { paymentId, status: Not('failed') });
      const left = others.reduce((rest, other) => rest - other.amount, payment.paidAmount ?? 0);
      if (amount > left) {
        const most = `At most ${formatMoney(left, currencyOf(payment))} can still be refunded`;
        throw conflict('REFUND_TOO_HIGH', left > 0 ? most : 'This payment was already refunded', { error: { left } });
      }
      const refund = Object.assign(new Refund(), {
        id: newId,
        paymentId,
        amount,
        reason,
        userId: auth.userId,
        status: 'pending',
        providerId: null,
      } satisfies Partial<Refund>);
      await tx.save(refund);
      await outbox.add(tx, sendRefund, { id: refund.id });
      return refund;
    });
  }

  listOf(paymentId: string): Promise<Refund[]> {
    return this.parts.db.getRepository(Refund).find({ where: { paymentId }, order: { id: 'ASC' } });
  }

  /** Sends a refund to the provider. If that may have happened before, it only asks how it went. */
  async process(id: string): Promise<void> {
    const { db, providers } = this.parts;
    await claimed(db, Refund, id, async (refund) => {
      const { status, attempts, paymentId, providerId, amount, createdAt } = refund;
      const payment = await db.getRepository(Payment).findOneByOrFail({ id: paymentId });
      const { checkoutId } = payment;
      if (checkoutId === null) throw new Error(`Payment ${paymentId} is paid, but has no checkout`);
      const provider = providers.get(payment.provider);
      if (status !== 'pending' || attempts > 1) {
        const sent = await lookUp(() => provider.findRefund({ reference: id, id: providerId, checkoutId }));
        if (sent) return this.update(refund, sent);
        if (status !== 'pending') return;
        // The provider has accepted it before, so never send it again.
        if (providerId !== null) throw new Error(`The provider does not find refund ${id} any more`);
        if (createdAt.getTime() < Date.now() - REPEAT_MS) {
          return this.update(refund, { id: null, status: 'failed' }, { unsure: true });
        }
      }
      const request = { reference: id, checkoutId, amount, currency: currencyOf(payment) };
      await this.update(refund, await this.send(provider, request));
    });
  }

  private async send(provider: PaymentProvider, request: RefundRequest): Promise<Outcome> {
    try {
      return await ask(() => provider.refund(request));
    } catch (error) {
      if (!(error instanceof PaymentRefused)) throw error;
      this.parts.logger.warn({ refund: request.reference, reason: error.message }, 'Refund refused');
      return { id: null, status: 'failed' };
    }
  }

  /** Also when it had ended before: a bank can refuse a refund days after the provider called it done. */
  private async update({ id, paymentId }: Refund, now: Outcome, { unsure = false } = {}): Promise<void> {
    const { db, outbox, payables } = this.parts;
    await inTransaction(db, async (tx) => {
      const payment = await lockPayment(tx, paymentId);
      const refund = await lockById(tx, Refund, id);
      const ended = refund?.status !== 'pending';
      if (!refund || (ended && (now.status === 'pending' || now.status === refund.status))) return;
      const before = refund.status === 'done' ? refund.amount : 0;
      const after = now.status === 'done' ? refund.amount : 0;
      await tx.save(Object.assign(refund, { status: now.status, providerId: now.id ?? refund.providerId }));
      if (now.status === 'failed') await outbox.add(tx, reportFailedRefund, { id, unsure });
      if (before === after) return;
      payment.refundedAmount += after - before;
      await tx.save(payment);
      // Money that never paid for the record also doesn't change it when it goes back.
      if (payment.problem) return;
      const money = { refunded: payment.refundedAmount, paid: payment.paidAmount ?? 0 };
      await payables[payment.payableType]?.markRefunded(tx, payment.payableId, money);
    });
  }

  /** Asks again about refunds that the provider has not finished yet. */
  checkPending(): Promise<number> {
    const due = (provider: string) =>
      this.parts.db.getRepository(Refund).find({
        where: { status: 'pending', updatedAt: LessThan(ago(5 * MINUTE)), payment: { provider } },
        // TypeORM can only sort by a column that it also reads.
        select: { id: true, updatedAt: true },
        order: { updatedAt: 'ASC' },
        take: BATCH,
      });
    return forEachProvider(this.parts, due, ({ id }) => this.process(id));
  }

  async report(id: string, unsure: boolean): Promise<void> {
    const { paymentId } = await this.parts.db.getRepository(Refund).findOneByOrFail({ id });
    const summary = unsure
      ? 'It is not known whether a refund was sent, so look at the website of the provider before you send another'
      : 'A refund failed, so the customer did not get the money';
    await this.parts.alerts.tell(`refund.failed:${id}`, summary, {
      refund: id,
      payment: paymentId,
      next: 'See "A refund that failed" in docs/payments.md',
    });
  }

  /** Once a day, about refunds that take longer than a customer expects. */
  async remind(): Promise<number> {
    const slow = await this.parts.db.getRepository(Refund).find({
      where: { status: 'pending', createdAt: LessThan(ago(3 * DAY)) },
      select: { id: true, paymentId: true },
      order: { createdAt: 'ASC' },
      take: BATCH,
    });
    if (slow.length > 0) {
      await this.parts.alerts.raise('refund.slow', 'Some refunds are not finished after 3 days', {
        refunds: slow.length,
        payments: slow.slice(0, 10).map(({ paymentId }) => paymentId),
        next: 'See "Refunds that take long" in docs/payments.md',
      });
    }
    return slow.length;
  }
}

/** How a refund stands. Without an ID when the provider never accepted it. */
type Outcome = Pick<ProviderRefund, 'status'> & { id: string | null };

/** It goes back in the currency in which it came. */
const currencyOf = ({ paidCurrency, currency }: Payment): string => paidCurrency ?? currency;
const ago = (ms: number) => new Date(Date.now() - ms);
