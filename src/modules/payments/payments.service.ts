import { randomUUIDv7 } from 'node:crypto';
import {
  type DataSource,
  type EntityManager,
  type FindOptionsWhere,
  IsNull,
  LessThan,
  MoreThan,
  Not,
  Raw,
} from 'typeorm';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config/config.js';
import { claimed } from '../../platform/db/claim.js';
import { dbErrorCode } from '../../platform/db/data-source.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { AppError, conflict, notFound } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import { DAY, defineJob, HOUR, MINUTE } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Logger } from '../../platform/logging/logger.js';
import { formatMoney } from '../../platform/money.js';
import type { Limit, RateLimiter } from '../../platform/security/rate-limiter.js';
import type { AlertService } from '../notifications/alert.service.js';
import { BATCH, forEachProvider } from './follow-up.js';
import type { Payables } from './payable.js';
import { Payment } from './payment.entity.js';
import { type Checkout, type PaymentProvider, PaymentRefused } from './provider.js';
import { ask, lookUp, type Providers } from './providers.js';

/** Closes the open payment of a record that doesn't need one any more, such as a cancelled order. */
export const closePayments = defineJob('payments.close', z.strictObject({ type: z.string(), id: z.uuid() }));
export const reportProblem = defineJob('payments.report-problem', z.strictObject({ id: z.uuid() }));

/** Without Redis nobody can count, so new payments then have to wait. */
const STARTS: Limit = { name: 'payment', max: 30, windowSeconds: 600, whenUnavailable: 'refuse' };
/** How long a customer has to pay. */
const OPEN_MS = 30 * MINUTE;
/** With less time left, the customer gets a new page instead of the one that is still open. */
const ENOUGH_MS = 5 * MINUTE;
const CLOSED = { status: 'closed', openSlot: null } as const;

export interface PaymentsParts {
  config: AppConfig;
  db: DataSource;
  logger: Logger;
  outbox: Outbox;
  limiter: RateLimiter;
  alerts: AlertService;
  providers: Providers;
  payables: Payables;
}

type Wanted = Pick<Payment, 'id' | 'payableType' | 'payableId' | 'userId' | 'provider' | 'amount' | 'currency'>;

/**
 * Payments for any kind of record, with any provider. Two rules make it safe: one record has at most one open
 * payment, and only the provider's own answer marks something as paid, never the app or a webhook.
 */
export class PaymentsService {
  constructor(private readonly parts: PaymentsParts) {}

  /**
   * Starts a payment for a record. The answer has the page where the customer pays. If one is already open
   * for the same price, it returns that one.
   */
  async start(
    auth: AuthContext,
    { type, id, provider: name, newId }: { type: string; id: string; provider?: string | undefined; newId: string },
  ): Promise<Payment> {
    const { limiter, providers, payables } = this.parts;
    await limiter.consume(STARTS, auth.userId);
    const provider = providers.choose(name);
    const payable = payables[type];
    if (!payable) throw new Error(`Nothing is listed under "${type}" in payables, see src/app/container.ts`);
    // Never from the request: an app could send any price.
    const { amount, currency, description } = await payable.price(id, auth);
    const payment = await this.reserve({
      id: newId,
      payableType: type,
      payableId: id,
      userId: auth.userId,
      provider: provider.name,
      amount,
      currency,
    });
    return payment.status === 'starting' ? this.openCheckout(payment.id, provider, description) : payment;
  }

  /** The payment that is open for this record, or a new one. */
  private async reserve(wanted: Wanted): Promise<Payment> {
    const { db } = this.parts;
    const { id, payableType, payableId } = wanted;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const found = await db.getRepository(Payment).findBy([{ payableType, payableId, openSlot: 1 }, { id }]);
      const open = found.find((payment) => payment.openSlot === 1);
      if (open && stillFits(open, wanted)) return open;
      if (open) {
        // Another provider, another price, too little time or no answer. First nobody may be able to pay the old one.
        const { status, problem } = await this.close(open.id);
        if (status === 'paid' && !problem) throw conflict('NOT_PAYABLE', 'This has already been paid');
      }
      const payment = Object.assign(new Payment(), wanted, {
        status: 'starting',
        openSlot: 1,
        expiresAt: new Date(Date.now() + OPEN_MS),
        checkoutId: null,
        checkoutUrl: null,
        paidAt: null,
        paidAmount: null,
        paidCurrency: null,
        refundedAmount: 0,
        problem: null,
        resolution: null,
      } satisfies Partial<Payment>);
      // The same request again, but its payment has ended. For example, the provider refused it.
      if (found.some((earlier) => earlier.id === id)) payment.id = randomUUIDv7();
      try {
        return await inTransaction(db, (tx) => tx.save(payment));
      } catch (error) {
        // Another request was faster. Look again.
        if (dbErrorCode(error) !== 'ER_DUP_ENTRY') throw error;
      }
    }
    throw conflict('IN_PROGRESS', 'Another payment is being started for this. Try again in a moment');
  }

  private openCheckout(id: string, provider: PaymentProvider, description: string): Promise<Payment> {
    const { db, config, logger } = this.parts;
    return claimed(db, Payment, id, async (payment) => {
      if (payment.status !== 'starting') return payment;
      const { amount, currency, expiresAt } = payment;
      const page = `${config.app.webUrl}/payments/${id}`;
      try {
        const lost =
          payment.attempts > 1 ? await lookUp(() => provider.findCheckout({ reference: id, id: null })) : null;
        const request = {
          reference: id,
          amount,
          currency,
          description,
          successUrl: page,
          cancelUrl: `${page}?cancelled=1`,
          expiresAt,
        };
        return await this.update(id, lost ?? (await ask(() => provider.createCheckout(request))));
      } catch (error) {
        if (!(error instanceof PaymentRefused)) throw error;
        logger.warn({ payment: id, provider: provider.name, reason: error.message }, 'Payment refused');
        await this.markClosed(id);
        throw new AppError(422, 'PAYMENT_REFUSED', error.message, { cause: error });
      }
    });
  }

  async get(id: string): Promise<Payment> {
    const payment = await this.parts.db.getRepository(Payment).findOneBy({ id });
    if (!payment) throw notFound('Payment');
    return payment;
  }

  /** A customer only sees their own payments. */
  async getFor(auth: AuthContext, id: string): Promise<Payment> {
    const payment = await this.get(id);
    if (payment.userId !== auth.userId && !auth.permissions.has('payments.read')) throw notFound('Payment');
    return payment;
  }

  /** Newest first. Returns one more than `limit` when there are more. */
  list(filter: { before?: string | undefined; limit: number; unresolved: boolean }): Promise<Payment[]> {
    const { before, limit, unresolved } = filter;
    return this.parts.db.getRepository(Payment).find({
      where: {
        ...(before === undefined ? {} : { id: LessThan(before) }),
        ...(unresolved ? UNRESOLVED : {}),
      },
      order: { id: 'DESC' },
      take: limit + 1,
    });
  }

  /** For the page that customers come back to, so they don't have to wait for the webhook. */
  async refresh(auth: AuthContext, id: string): Promise<Payment> {
    const payment = await this.getFor(auth, id);
    // Also when we closed it, because the money can still arrive.
    const due = payment.status !== 'paid' && (await this.parts.limiter.isFirst('payment-check', id, 5));
    return due ? this.check(id) : payment;
  }

  /** Asks the provider how a payment is doing. A webhook only says that it is time to ask. */
  async check(id: string): Promise<Payment> {
    const payment = await this.get(id);
    if (payment.status === 'paid') return payment;
    const provider = this.parts.providers.get(payment.provider);
    const checkout = await lookUp(() => provider.findCheckout({ reference: id, id: payment.checkoutId }));
    return checkout ? this.update(id, checkout) : payment;
  }

  /** Brings our record in line with the provider. Harmless to repeat, also by several processes at once. */
  private update(id: string, checkout: Checkout): Promise<Payment> {
    return inTransaction(this.parts.db, async (tx) => {
      const payment = await lockPayment(tx, id);
      if (payment.status === 'paid') return payment;
      if (checkout.status === 'paid') await this.settle(tx, payment, checkout);
      else if (checkout.status === 'closed') Object.assign(payment, CLOSED);
      else if (payment.status === 'starting') {
        Object.assign(payment, { status: 'open', checkoutId: checkout.id, checkoutUrl: checkout.url });
      }
      return tx.save(payment);
    });
  }

  /** The money is there. Either it pays for the record, or somebody has to look at it. */
  private async settle(tx: EntityManager, payment: Payment, checkout: Checkout): Promise<void> {
    const { config, outbox, payables } = this.parts;
    const { id, amount, currency, live, paidAt = new Date() } = checkout;
    const { payableType: type, payableId } = payment;
    const arrived = { paidAt, paidAmount: amount, paidCurrency: currency };
    Object.assign(payment, { status: 'paid', openSlot: null, checkoutId: id, ...arrived });
    if (live !== config.production) payment.problem = 'wrong-mode';
    else if (currency !== payment.currency) payment.problem = 'wrong-currency';
    else if (amount !== payment.amount) payment.problem = 'wrong-amount';
    else {
      const outcome = (await payables[type]?.markPaid(tx, payableId, { amount, currency })) ?? 'not-payable';
      payment.problem = outcome === 'paid' ? null : outcome;
    }
    if (payment.problem) await outbox.add(tx, reportProblem, { id: payment.id });
    // This one came late, and meanwhile the customer has started another payment for the same record.
    const other = { payableType: type, payableId, openSlot: 1, id: Not(payment.id) } as const;
    if (!payment.problem && (await tx.existsBy(Payment, other))) {
      await outbox.add(tx, closePayments, { type, id: payableId });
    }
  }

  /** Closes the page at the provider first, so that nobody can pay there any more. */
  close(id: string): Promise<Payment> {
    const { db, providers } = this.parts;
    return claimed(db, Payment, id, async (payment) => {
      if (payment.openSlot === null) return payment;
      const provider = providers.get(payment.provider);
      const checkoutId =
        payment.checkoutId ?? (await lookUp(() => provider.findCheckout({ reference: id, id: null })))?.id;
      if (checkoutId !== undefined && (await closeAt(provider, checkoutId)) === 'already-paid') return this.check(id);
      return this.markClosed(id);
    });
  }

  private markClosed(id: string): Promise<Payment> {
    return inTransaction(this.parts.db, async (tx) => {
      const payment = await lockPayment(tx, id);
      return payment.openSlot === null ? payment : tx.save(Object.assign(payment, CLOSED));
    });
  }

  async closeFor(type: string, id: string): Promise<void> {
    const where = { payableType: type, payableId: id, openSlot: 1 } as const;
    const open = await this.parts.db.getRepository(Payment).findOneBy(where);
    if (open) await this.close(open.id);
  }

  /** Closes payments that nobody finished in time. */
  closeExpired(): Promise<number> {
    return this.each([{ openSlot: 1, expiresAt: LessThan(new Date()) }], (id) => this.close(id));
  }

  /** Webhooks get lost, so open payments are also checked now and then. */
  checkOpen(): Promise<number> {
    const open = { openSlot: 1, expiresAt: MoreThan(new Date()), createdAt: LessThan(ago(5 * MINUTE)) } as const;
    return this.each([open], (id) => this.checkInTurn(id));
  }

  /**
   * A payment that was under way while its page closed can still go through. So closed ones are asked about every
   * hour at first, and then once a day for a week.
   */
  checkClosed(): Promise<number> {
    const closed = { openSlot: IsNull(), status: 'closed' } as const;
    return this.each(
      [
        { ...closed, expiresAt: MoreThan(ago(3 * HOUR)), updatedAt: LessThan(ago(HOUR)) },
        { ...closed, expiresAt: MoreThan(ago(7 * DAY)), updatedAt: LessThan(ago(DAY)) },
      ],
      (id) => this.checkInTurn(id),
    );
  }

  /** With a claim, because that writes down when it was last tried. */
  private checkInTurn(id: string): Promise<Payment> {
    return claimed(this.parts.db, Payment, id, () => this.check(id));
  }

  private each(where: FindOptionsWhere<Payment>[], work: (id: string) => Promise<unknown>): Promise<number> {
    const due = (provider: string) =>
      this.parts.db.getRepository(Payment).find({
        where: where.map((one) => ({ ...one, provider })),
        select: { id: true },
        order: { updatedAt: 'ASC' },
        take: BATCH,
      });
    return forEachProvider(this.parts, due, ({ id }) => work(id));
  }

  /** An hour after its end a payment must be paid or closed. If not, somebody has to look why. */
  async reportStuck(): Promise<number> {
    const [[oldest], payments] = await this.parts.db.getRepository(Payment).findAndCount({
      where: { openSlot: 1, expiresAt: LessThan(ago(HOUR)) },
      order: { expiresAt: 'ASC' },
      take: 1,
    });
    if (!oldest) return 0;
    const { id, provider } = oldest;
    const next = 'See "Payments that can not be finished" in docs/payments.md';
    // Named after the oldest, so the next trouble is reported at once and the same one only once a day.
    const kind = `payment.stuck:${id}`;
    await this.parts.alerts.raise(
      kind,
      'Some payments can not be finished',
      { payments, oldest: id, provider, next },
      DAY,
    );
    return payments;
  }

  /** Tells the people who run the shop about money that doesn't pay for anything. */
  async report(id: string): Promise<void> {
    const { amount, currency, paidAmount, paidCurrency, payableType, payableId, problem } = await this.get(id);
    await this.parts.alerts.tell(`payment.problem:${id}`, 'Money arrived that does not pay for anything', {
      payment: id,
      for: `${payableType} ${payableId}`,
      problem,
      asked: formatMoney(amount, currency),
      arrived: formatMoney(paidAmount ?? 0, paidCurrency ?? currency),
      next: 'See "Money that does not pay for anything" in docs/payments.md',
    });
  }

  /** For a problem that was solved elsewhere, such as a refund on the provider's own website. */
  resolve(id: string, note: string): Promise<Payment> {
    return inTransaction(this.parts.db, async (tx) => {
      const payment = await lockPayment(tx, id);
      if (!payment.problem) throw conflict('NO_PROBLEM', 'This payment has no problem');
      return tx.save(Object.assign(payment, { resolution: note }));
    });
  }

  /** Once a day, so that nobody forgets. */
  async remind(): Promise<number> {
    const count = await this.parts.db.getRepository(Payment).countBy(UNRESOLVED);
    if (count > 0) {
      await this.parts.alerts.raise('payment.unresolved', 'Some payments still wait for a refund', { payments: count });
    }
    return count;
  }
}

/** Money that doesn't pay for anything, and that nobody has given back yet. */
const UNRESOLVED = {
  problem: Not(IsNull()),
  resolution: IsNull(),
  refundedAmount: Raw((column) => `${column} < paidAmount`),
};

const stillFits = (open: Payment, { userId, provider, amount, currency }: Wanted): boolean =>
  open.userId === userId &&
  open.provider === provider &&
  open.amount === amount &&
  open.currency === currency &&
  open.expiresAt.getTime() - Date.now() > ENOUGH_MS &&
  // Some providers save their own error, and give it again for the same ID. Then only a new payment helps.
  !(open.status === 'starting' && open.attempts >= 2);

const ago = (ms: number) => new Date(Date.now() - ms);

async function closeAt(provider: PaymentProvider, checkoutId: string): Promise<'closed' | 'already-paid'> {
  try {
    return await ask(() => provider.closeCheckout(checkoutId));
  } catch (error) {
    if (!(error instanceof PaymentRefused)) throw error;
    const message = 'A payment for this is still under way. Try again in a few minutes';
    throw conflict('IN_PROGRESS', message, { cause: error });
  }
}

export async function lockPayment(tx: EntityManager, id: string): Promise<Payment> {
  const payment = await lockById(tx, Payment, id);
  if (!payment) throw notFound('Payment');
  return payment;
}
