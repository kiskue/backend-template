import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Refund } from '../../../src/modules/payments/payment.entity.js';
import { PaymentRefused } from '../../../src/modules/payments/provider.js';
import type { Call, Person } from '../../support/api.js';
import { codeOf, createTicketShop, dataOf, PRICE, type Shown, type TicketShop } from '../../support/tickets.js';

let shop: TicketShop;
let who: Person;
let as: Call;
let cashier: Person;
let staff: Call;
beforeAll(async () => {
  shop = await createTicketShop();
  who = await shop.person();
  as = await shop.phone(who);
  cashier = await shop.person({ can: ['payments.read', 'payments.refund'], mfa: true });
  staff = await shop.phone(cashier);
});
beforeEach(async () => {
  await shop.resetLimits();
  await shop.app.admin.query('DELETE FROM outbox_messages');
});
afterEach(() => void vi.restoreAllMocks());
afterAll(() => shop.stop());

/** A ticket that was paid, and its payment. */
async function paid(changes = {}): Promise<{ id: string; payment: Shown }> {
  const id = await shop.ticket(who, changes);
  const payment = dataOf(await shop.start(as, id).expect(201));
  await shop.payAt(shop.fake, payment.id);
  await shop.container.payments.check(payment.id);
  return { id, payment };
}
const refund = (paymentId: string, amount: number, key = randomUUID(), by = staff) =>
  by('post', `/payments/${paymentId}/refunds`, { amount, reason: 'Broken' }).set('Idempotency-Key', key);
const refundsOf = async (paymentId: string) =>
  dataOf<Refund[]>(await staff('get', `/payments/${paymentId}/refunds`).expect(200));
const statusesOf = async (paymentId: string) => (await refundsOf(paymentId)).map(({ status }) => status);

describe('a refund', () => {
  it('goes to the provider in the background, and then changes the ticket', async () => {
    const { id, payment } = await paid();
    const res = await refund(payment.id, PRICE).expect(202);
    expect(dataOf(res)).toMatchObject({ amount: PRICE, status: 'pending', reason: 'Broken', userId: cashier.id });
    expect(await shop.statusOf(id)).toBe('paid');
    await shop.runJobs();
    expect(await statusesOf(payment.id)).toEqual(['done']);
    expect((await shop.read(payment.id)).refundedAmount).toBe(PRICE);
    expect(await shop.statusOf(id)).toBe('refunded');
    const [entry] = await shop.app.history({ entity: 'refunds', action: 'create' });
    expect(entry).toMatchObject({ actorId: cashier.id });
  });

  it('can be a part, but all parts together never exceed what was paid', async () => {
    const { id, payment } = await paid();
    await refund(payment.id, 10_000).expect(202);
    const tooMuch = await refund(payment.id, 9_951).expect(409);
    expect(tooMuch.body).toMatchObject({
      code: 'REFUND_TOO_HIGH',
      message: 'At most ₱99.50 can still be refunded',
      error: { left: 9_950 },
    });
    await shop.runJobs();
    expect(await shop.statusOf(id)).toBe('paid');
    await refund(payment.id, 9_950).expect(202);
    await shop.runJobs();
    expect(await shop.statusOf(id)).toBe('refunded');
    expect(codeOf(await refund(payment.id, 1).expect(409))).toBe('REFUND_TOO_HIGH');
  });

  it('can not be too high when 20 are asked at the same moment', async () => {
    const { payment } = await paid({ price: 1000 });
    const answers = await Promise.all(Array.from({ length: 20 }, () => refund(payment.id, 250)));
    expect(answers.filter((res) => res.status === 202)).toHaveLength(4);
    const others = answers.filter((res) => res.status !== 202).map(codeOf);
    expect(others).toEqual(Array(16).fill('REFUND_TOO_HIGH'));
    await shop.runJobs();
    expect(await shop.read(payment.id)).toMatchObject({ paidAmount: 1000, refundedAmount: 1000 });
  });

  it('happens once for the same key', async () => {
    const { payment } = await paid();
    const key = randomUUID();
    const first = await refund(payment.id, 100, key).expect(202);
    expect((await refund(payment.id, 100, key).expect(202)).body).toEqual(first.body);
    expect(codeOf(await refund(payment.id, 200, key).expect(422))).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await refundsOf(payment.id)).toHaveLength(1);
    const body = { amount: 100, reason: 'Broken' };
    const missing = await staff('post', `/payments/${payment.id}/refunds`, body).expect(400);
    expect(codeOf(missing)).toBe('IDEMPOTENCY_KEY_MISSING');
  });

  it('needs a permission and a fresh code from the authenticator app [ISO 8.2, 8.5]', async () => {
    const { payment } = await paid();
    const reader = await shop.phone(await shop.person({ can: ['payments.read'] }));
    expect(codeOf(await refund(payment.id, 100, randomUUID(), as).expect(403))).toBe('FORBIDDEN');
    expect(codeOf(await refund(payment.id, 100, randomUUID(), reader).expect(403))).toBe('FORBIDDEN');
    const without = await shop.phone(await shop.person({ can: ['payments.refund'] }));
    expect(codeOf(await refund(payment.id, 100, randomUUID(), without).expect(403))).toBe('MFA_SETUP_REQUIRED');
    const old = 'UPDATE sessions SET mfaAt = ? WHERE userId = ?';
    await shop.app.admin.query(old, [new Date(Date.now() - 301_000), cashier.id]);
    expect(codeOf(await refund(payment.id, 100).expect(403))).toBe('MFA_REQUIRED');
    await staff('post', '/me/mfa/check', { code: await cashier.code() }).expect(200);
    await refund(payment.id, 100).expect(202);
  });

  it('is only possible for money that arrived', async () => {
    const payment = dataOf(await shop.start(as, await shop.ticket(who)).expect(201));
    expect(codeOf(await refund(payment.id, 100).expect(409))).toBe('NOT_PAID');
    await refund(randomUUID(), 100).expect(404);
    for (const amount of [0, -5, 1.5]) await refund(payment.id, amount).expect(400);
  });

  it('is not sent twice when the answer of the provider got lost', async () => {
    const { payment } = await paid();
    const send = shop.fake.refund.bind(shop.fake);
    const spy = vi.spyOn(shop.fake, 'refund').mockImplementationOnce(async (request) => {
      await send(request);
      throw new Error('Timeout');
    });
    const { id } = dataOf(await refund(payment.id, 500).expect(202));
    const { refunds } = shop.container;
    await expect(refunds.process(id)).rejects.toMatchObject({ status: 503 });
    expect(await statusesOf(payment.id)).toEqual(['pending']);
    await refunds.process(id);
    expect(await statusesOf(payment.id)).toEqual(['done']);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await shop.read(payment.id)).refundedAmount).toBe(500);
  });

  it('is sent once when several workers take it at the same moment', async () => {
    const { payment } = await paid();
    const spy = vi.spyOn(shop.fake, 'refund');
    const { id } = dataOf(await refund(payment.id, 500).expect(202));
    const { refunds } = shop.container;
    await Promise.allSettled(Array.from({ length: 10 }, () => refunds.process(id)));
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await shop.read(payment.id)).refundedAmount).toBe(500);
  });

  it('that the provider refuses raises an alert, and can be tried again', async () => {
    const { id, payment } = await paid();
    vi.spyOn(shop.fake, 'refund').mockRejectedValueOnce(new PaymentRefused('Not enough balance'));
    await refund(payment.id, PRICE).expect(202);
    await shop.runJobs();
    expect(await statusesOf(payment.id)).toEqual(['failed']);
    expect(await shop.statusOf(id)).toBe('paid');
    expect(shop.emails.at(-1)?.subject).toContain('A refund failed');
    await refund(payment.id, PRICE).expect(202);
    await shop.runJobs();
    expect(await statusesOf(payment.id)).toEqual(['failed', 'done']);
    expect(await shop.statusOf(id)).toBe('refunded');
  });

  it('that takes the provider some days is asked about until it is done', async () => {
    const { id, payment } = await paid();
    const send = shop.fake.refund.bind(shop.fake);
    const slow = { id: 'refund_slow', status: 'pending' } as const;
    const sent = vi.spyOn(shop.fake, 'refund').mockImplementation(async (one) => ({ ...(await send(one)), ...slow }));
    const find = vi.spyOn(shop.fake, 'findRefund').mockResolvedValue(slow);
    await refund(payment.id, PRICE).expect(202);
    await shop.runJobs();
    const { refunds } = shop.container;
    expect(await refunds.checkPending()).toBe(0);
    const longAgo = () =>
      shop.app.admin.query('UPDATE refunds SET updatedAt = ? WHERE paymentId = ?', [
        new Date(Date.now() - 400_000),
        payment.id,
      ]);
    await longAgo();
    expect(await refunds.checkPending()).toBe(1);
    expect(await statusesOf(payment.id)).toEqual(['pending']);
    expect(await shop.statusOf(id)).toBe('paid');
    find.mockResolvedValue({ ...slow, status: 'done' });
    await longAgo();
    await refunds.checkPending();
    expect(await statusesOf(payment.id)).toEqual(['done']);
    expect(await shop.statusOf(id)).toBe('refunded');
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('that a bank refuses days later counts as failed, and the ticket is paid again', async () => {
    const { id, payment } = await paid();
    const { id: refundId } = dataOf(await refund(payment.id, PRICE).expect(202));
    await shop.runJobs();
    expect(await shop.statusOf(id)).toBe('refunded');
    const find = vi.spyOn(shop.fake, 'findRefund').mockResolvedValue({ id: 'refund_1', status: 'failed' });
    const { refunds, paymentEvents } = shop.container;
    const tell = async () => {
      await paymentEvents.receive('fake', shop.fake.webhook('refund.changed', refundId));
      await shop.runJobs();
    };
    await tell();
    expect(find).toHaveBeenLastCalledWith({
      reference: refundId,
      id: expect.stringMatching(/^refund_/) as string,
      checkoutId: (await shop.read(payment.id)).checkoutId,
    });
    expect(await statusesOf(payment.id)).toEqual(['failed']);
    expect((await shop.read(payment.id)).refundedAmount).toBe(0);
    expect(await shop.statusOf(id)).toBe('paid');
    expect(shop.emails.at(-1)?.subject).toContain('A refund failed, so the customer did not get the money');

    // And the other way around, for example when a first try went through after all.
    find.mockResolvedValue({ id: 'refund_1', status: 'done' });
    await tell();
    await refunds.process(refundId);
    expect(await statusesOf(payment.id)).toEqual(['done']);
    expect((await shop.read(payment.id)).refundedAmount).toBe(PRICE);
    expect(await shop.statusOf(id)).toBe('refunded');
  });

  it('is never sent again after a day, because the provider has forgotten the first try by then', async () => {
    const { payment } = await paid();
    const send = shop.fake.refund.bind(shop.fake);
    const spy = vi.spyOn(shop.fake, 'refund').mockImplementation(async (request) => {
      await send(request);
      throw new Error('Timeout');
    });
    // This provider can't search, so it never knows.
    vi.spyOn(shop.fake, 'findRefund').mockResolvedValue(null);
    const { refunds } = shop.container;
    const { id } = dataOf(await refund(payment.id, 500).expect(202));
    await shop.app.admin.query('DELETE FROM outbox_messages');
    await expect(refunds.process(id)).rejects.toMatchObject({ status: 503 });
    await expect(refunds.process(id)).rejects.toMatchObject({ status: 503 });
    expect(spy.mock.calls.map(([request]) => request.reference)).toEqual([id, id]);
    const old = new Date(Date.now() - 23.5 * 3_600_000);
    await shop.app.admin.query('UPDATE refunds SET createdAt = ? WHERE id = ?', [old, id]);
    await refunds.process(id);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await statusesOf(payment.id)).toEqual(['failed']);
    await shop.runJobs();
    expect(shop.emails.at(-1)?.text).toContain('look at the website of the provider before you send another');
  });

  it('that was never sent can still go after a day, for example when the worker was off', async () => {
    const { payment } = await paid();
    const { id } = dataOf(await refund(payment.id, 500).expect(202));
    const old = new Date(Date.now() - 48 * 3_600_000);
    await shop.app.admin.query('UPDATE refunds SET createdAt = ? WHERE id = ?', [old, id]);
    await shop.runJobs();
    expect(await statusesOf(payment.id)).toEqual(['done']);
  });

  it('that is not finished after 3 days is in the daily reminder', async () => {
    const { payment } = await paid();
    const { id } = dataOf(await refund(payment.id, 500).expect(202));
    const { refunds } = shop.container;
    const before = await refunds.remind();
    const old = new Date(Date.now() - 73 * 3_600_000);
    await shop.app.admin.query('UPDATE refunds SET createdAt = ? WHERE id = ?', [old, id]);
    expect(await refunds.remind()).toBe(before + 1);
    expect(shop.emails.at(-1)?.subject).toContain('Some refunds are not finished after 3 days');
    expect(shop.emails.at(-1)?.text).toContain(payment.id);
    await shop.runJobs();
    expect(await refunds.remind()).toBe(before);
  });

  it('goes back in the currency that arrived', async () => {
    const payment = dataOf(await shop.start(as, await shop.ticket(who)).expect(201));
    await shop.payAt(shop.fake, payment.id, { currency: 'USD' });
    await shop.container.payments.check(payment.id);
    expect(await shop.read(payment.id)).toMatchObject({ problem: 'wrong-currency', paidCurrency: 'USD' });
    const send = vi.spyOn(shop.fake, 'refund');
    await refund(payment.id, PRICE).expect(202);
    await shop.runJobs();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ amount: PRICE, currency: 'USD' }));
  });

  it('of money that paid for nothing leaves the ticket alone, and ends the daily reminder', async () => {
    const id = await shop.ticket(who);
    const payment = dataOf(await shop.start(as, id).expect(201));
    await shop.payAt(shop.fake, payment.id, { amount: 777 });
    await shop.container.payments.check(payment.id);
    const before = await shop.container.payments.remind();
    expect(before).toBeGreaterThan(0);
    await refund(payment.id, 777).expect(202);
    await shop.runJobs();
    expect(await shop.read(payment.id)).toMatchObject({ refundedAmount: 777, problem: 'wrong-amount' });
    expect(await shop.statusOf(id)).toBe('unpaid');
    expect(await shop.container.payments.remind()).toBe(before - 1);
  });

  it('on the website of the provider also ends the reminder, once staff say so', async () => {
    const { payment: fine } = await paid();
    const payment = dataOf(await shop.start(as, await shop.ticket(who)).expect(201));
    await shop.payAt(shop.fake, payment.id, { amount: 777 });
    await shop.container.payments.check(payment.id);
    const before = await shop.container.payments.remind();
    const note = { note: 'Refunded in their dashboard' };
    await as('post', `/payments/${payment.id}/resolve`, note).expect(403);
    const solved = dataOf(await staff('post', `/payments/${payment.id}/resolve`, note).expect(200));
    expect(solved).toMatchObject({ problem: 'wrong-amount', resolution: note.note });
    expect(await shop.container.payments.remind()).toBe(before - 1);
    const [entry] = (await shop.app.history({ entity: 'payments', entityId: payment.id })).slice(-1);
    expect(entry).toMatchObject({ actorId: cashier.id, changes: { resolution: { new: note.note } } });
    expect(codeOf(await staff('post', `/payments/${fine.id}/resolve`, note).expect(409))).toBe('NO_PROBLEM');
  });
});
