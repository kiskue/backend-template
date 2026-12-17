import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Payment } from '../../../src/modules/payments/payment.entity.js';
import { PaymentRefused } from '../../../src/modules/payments/provider.js';
import type { Call, Person } from '../../support/api.js';
import { codeOf, createTicketShop, dataOf, PRICE, type Shown, type TicketShop } from '../../support/tickets.js';

let shop: TicketShop;
let who: Person;
let as: Call;
beforeAll(async () => {
  shop = await createTicketShop();
  who = await shop.person();
  as = await shop.phone(who);
});
beforeEach(() => shop.resetLimits());
afterEach(() => void vi.restoreAllMocks());
afterAll(() => shop.stop());

const rowsOf = (payableId: string) => shop.container.db.getRepository(Payment).findBy({ payableId });
const started = async (ticketId: string, options = {}) => dataOf(await shop.start(as, ticketId, options).expect(201));
const change = (id: string, sql: string, ...values: unknown[]) =>
  shop.app.admin.query(`UPDATE payments SET ${sql} WHERE id = ?`, [...values, id]);
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

describe('starting a payment', () => {
  it('gives the page to pay, for the price in the database', async () => {
    const id = await shop.ticket(who);
    const payment = await started(id);
    expect(payment).toMatchObject({
      payable: { type: 'ticket', id },
      status: 'open',
      amount: PRICE,
      currency: 'PHP',
      provider: 'fake',
      paidAt: null,
      problem: null,
    });
    expect(payment.checkoutUrl).toMatch(/^http:\/\/localhost:4000\/fake-payments\/checkout_/);
    const left = new Date(payment.expiresAt).getTime() - Date.now();
    expect(left / 60_000).toBeGreaterThan(29);
    expect(await shop.statusOf(id)).toBe('unpaid');
  });

  it('refuses a price, currency or status from the app [ISO 8.28]', async () => {
    const id = await shop.ticket(who);
    for (const extra of [{ amount: 1 }, { currency: 'PHP' }, { status: 'paid' }]) {
      const body = { provider: 'fake', ...extra };
      const res = await as('post', `/tickets/${id}/payments`, body).set('Idempotency-Key', randomUUID()).expect(400);
      expect(codeOf(res)).toBe('VALIDATION_FAILED');
    }
    expect(await rowsOf(id)).toEqual([]);
  });

  it('needs a key, and gives the same payment for the same key', async () => {
    const id = await shop.ticket(who);
    const missing = await as('post', `/tickets/${id}/payments`, { provider: 'fake' }).expect(400);
    expect(codeOf(missing)).toBe('IDEMPOTENCY_KEY_MISSING');
    const key = randomUUID();
    const first = await started(id, { key });
    expect(await started(id, { key })).toEqual(first);
    expect(await rowsOf(id)).toHaveLength(1);
  });

  it('gives the page that is already open, also with a new key', async () => {
    const create = vi.spyOn(shop.fake, 'createCheckout');
    const id = await shop.ticket(who);
    const first = await started(id);
    expect(await started(id)).toEqual(first);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('makes one payment when it is asked 20 times at the same moment', async () => {
    const create = vi.spyOn(shop.fake, 'createCheckout');
    const id = await shop.ticket(who);
    const answers = await Promise.all(Array.from({ length: 20 }, () => shop.start(as, id)));
    const good = answers.filter((res) => res.status === 201).map((res) => dataOf(res).id);
    expect(new Set(good).size).toBe(1);
    const others = answers.filter((res) => res.status !== 201).map((res) => [res.status, codeOf(res)]);
    expect(others).toEqual(others.map(() => [409, 'IN_PROGRESS']));
    expect(await rowsOf(id)).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('closes the first page before it opens one for another price', async () => {
    const id = await shop.ticket(who);
    const first = await started(id);
    await shop.app.admin.query('UPDATE tickets SET price = 500 WHERE id = ?', [id]);
    const second = await started(id);
    expect(second).toMatchObject({ status: 'open', amount: 500 });
    expect(second.id).not.toBe(first.id);
    expect(await shop.read(first.id)).toMatchObject({ status: 'closed', openSlot: null });
    expect(await shop.payAt(shop.fake, first.id)).toBe(false);
    expect(await shop.payAt(shop.fake, second.id)).toBe(true);
  });

  it('closes the first page before it opens one at another provider', async () => {
    const order: string[] = [];
    const close = shop.fake.closeCheckout.bind(shop.fake);
    const create = shop.other.createCheckout.bind(shop.other);
    vi.spyOn(shop.fake, 'closeCheckout').mockImplementation((id) => (order.push('close'), close(id)));
    vi.spyOn(shop.other, 'createCheckout').mockImplementation((request) => (order.push('create'), create(request)));
    const id = await shop.ticket(who);
    const first = await started(id);
    const second = await started(id, { provider: 'other' });
    expect(order).toEqual(['close', 'create']);
    expect(second.provider).toBe('other');
    expect(await shop.payAt(shop.fake, first.id)).toBe(false);
  });

  it('opens nothing new when the first page was just paid', async () => {
    const id = await shop.ticket(who);
    const first = await started(id);
    await shop.payAt(shop.fake, first.id);
    const res = await shop.start(as, id, { provider: 'other' }).expect(409);
    expect(codeOf(res)).toBe('NOT_PAYABLE');
    expect(await shop.statusOf(id)).toBe('paid');
    expect(await rowsOf(id)).toHaveLength(1);
  });

  it('does not open a second page while a payment on the first one is under way', async () => {
    const id = await shop.ticket(who);
    const first = await started(id);
    const refuse = () => Promise.reject(new PaymentRefused('A payment is being processed'));
    vi.spyOn(shop.fake, 'closeCheckout').mockImplementation(refuse);
    const res = await shop.start(as, id, { provider: 'other' }).expect(409);
    expect(res.body).toMatchObject({ code: 'IN_PROGRESS', message: /still under way/ as unknown as string });
    // A "no" to a question says nothing about the money.
    vi.spyOn(shop.fake, 'findCheckout').mockImplementation(refuse);
    expect(codeOf(await as('post', `/payments/${first.id}/check`).expect(503))).toBe('SERVICE_UNAVAILABLE');
    expect(await rowsOf(id)).toMatchObject([{ id: first.id, status: 'open', openSlot: 1 }]);
  });

  it('gives a fresh page when the open one has little time left', async () => {
    const id = await shop.ticket(who);
    const first = await started(id);
    await change(first.id, 'expiresAt = ?', new Date(Date.now() + 60_000));
    const second = await started(id);
    expect(second.id).not.toBe(first.id);
    expect(await shop.payAt(shop.fake, first.id)).toBe(false);
  });

  it('finds the first checkout again when the answer of the provider got lost', async () => {
    const create = shop.fake.createCheckout.bind(shop.fake);
    const spy = vi.spyOn(shop.fake, 'createCheckout').mockImplementationOnce(async (request) => {
      await create(request);
      throw new Error('Timeout');
    });
    const id = await shop.ticket(who);
    const key = randomUUID();
    expect(codeOf(await shop.start(as, id, { key }).expect(503))).toBe('SERVICE_UNAVAILABLE');
    const payment = await started(id, { key });
    expect(payment.status).toBe('open');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await rowsOf(id)).toHaveLength(1);
  });

  it('starts over with a new ID when the provider keeps giving the same error for the first one', async () => {
    const create = shop.fake.createCheckout.bind(shop.fake);
    const asked: string[] = [];
    vi.spyOn(shop.fake, 'createCheckout').mockImplementation((request) => {
      asked.push(request.reference);
      // What some providers do: they save their own error together with the idempotency key.
      return request.reference === asked[0] ? Promise.reject(new Error('500')) : create(request);
    });
    const id = await shop.ticket(who);
    const key = randomUUID();
    for (let count = 0; count < 2; count += 1) await shop.start(as, id, { key }).expect(503);
    const payment = await started(id, { key });
    expect(payment.status).toBe('open');
    expect(asked).toEqual([asked[0], asked[0], payment.id]);
    expect((await shop.read(asked[0] ?? '')).status).toBe('closed');
  });

  it('can be repeated when the provider was down, or when somebody asks again without the key', async () => {
    vi.spyOn(shop.fake, 'createCheckout').mockRejectedValueOnce(new Error('Down'));
    const id = await shop.ticket(who);
    await shop.start(as, id).expect(503);
    expect(await rowsOf(id)).toMatchObject([{ status: 'starting', claimedUntil: null }]);
    expect((await started(id)).status).toBe('open');
    expect(await rowsOf(id)).toHaveLength(1);
  });

  it('says why the provider refuses, and works again with the same key', async () => {
    vi.spyOn(shop.fake, 'createCheckout').mockRejectedValueOnce(new PaymentRefused('At least ₱20 is needed'));
    const id = await shop.ticket(who);
    const key = randomUUID();
    const res = await shop.start(as, id, { key }).expect(422);
    expect(res.body).toMatchObject({ code: 'PAYMENT_REFUSED', message: 'At least ₱20 is needed' });
    expect(await rowsOf(id)).toMatchObject([{ status: 'closed', openSlot: null }]);
    expect((await started(id, { key })).status).toBe('open');
  });

  it('is only possible for your own things, and only while they are unpaid [ISO 8.3]', async () => {
    const stranger = await shop.phone(await shop.person());
    const id = await shop.ticket(who);
    await shop.start(stranger, id).expect(404);
    await shop.start(as, randomUUID()).expect(404);
    const paid = await shop.ticket(who, { status: 'paid' });
    expect(codeOf(await shop.start(as, paid).expect(409))).toBe('NOT_PAYABLE');
  });

  it('asks to choose when there are several ways to pay', async () => {
    const providers = dataOf<object[]>(await as('get', '/payment-providers').expect(200));
    expect(providers).toEqual([
      { name: 'fake', title: 'Test payment' },
      { name: 'other', title: 'Another way to pay' },
    ]);
    const id = await shop.ticket(who);
    for (const body of [{}, { provider: 'paypal' }]) {
      const res = await as('post', `/tickets/${id}/payments`, body).set('Idempotency-Key', randomUUID()).expect(400);
      expect(res.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        errors: [{ field: 'provider', message: 'Choose one of these: fake, other' }],
      });
    }
  });

  it('is limited for each person [ISO 8.6]', async () => {
    const id = await shop.ticket(who);
    for (let count = 0; count < 30; count += 1) await started(id);
    await shop.start(as, id).expect(429);
  });
});

describe('a paid payment', () => {
  /** A ticket with an open page, paid or not. */
  async function open(changes = {}) {
    const id = await shop.ticket(who, changes);
    return { id, payment: await started(id) };
  }
  const check = async (id: string) => dataOf(await as('post', `/payments/${id}/check`).expect(200));

  it('is found out when the customer comes back, even without a webhook', async () => {
    const { id, payment } = await open();
    expect((await check(payment.id)).status).toBe('open');
    await shop.resetLimits();
    await shop.payAt(shop.fake, payment.id);
    const paid = await check(payment.id);
    expect(paid).toMatchObject({ status: 'paid', paidAmount: PRICE, checkoutUrl: null, problem: null });
    expect(paid.paidAt).not.toBeNull();
    expect(await shop.statusOf(id)).toBe('paid');
  });

  it('is not asked for again and again', async () => {
    const find = vi.spyOn(shop.fake, 'findCheckout');
    const { payment } = await open();
    find.mockClear();
    for (let count = 0; count < 5; count += 1) await check(payment.id);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('pays once, even when 20 processes find out at the same moment', async () => {
    const { id, payment } = await open();
    await shop.payAt(shop.fake, payment.id);
    const { payments } = shop.container;
    const results = await Promise.all(Array.from({ length: 20 }, () => payments.check(payment.id)));
    expect(new Set(results.map(({ status }) => status))).toEqual(new Set(['paid']));
    expect(await shop.changesOf(id)).toEqual(['paid']);
  });

  it.each([
    ['wrong-amount', { amount: PRICE - 1 }, /199\.49/],
    ['wrong-currency', { currency: 'USD' }, /arrived: \$199\.50/],
    ['wrong-mode', { live: true }, /199\.50/],
  ])('does not count with a %s, and somebody is told', async (problem, wrong, arrived) => {
    const { id, payment } = await open();
    await shop.payAt(shop.fake, payment.id, wrong);
    expect(await check(payment.id)).toMatchObject({ status: 'paid', problem });
    expect(await shop.statusOf(id)).toBe('unpaid');
    await shop.runJobs();
    const alert = shop.emails.at(-1);
    expect(alert).toMatchObject({ to: 'ops@company.test' });
    expect(alert?.text).toContain(payment.id);
    expect(alert?.text).toContain(problem);
    expect(alert?.text).toMatch(arrived);
  });

  it('for something that was cancelled meanwhile waits for a refund', async () => {
    const { id, payment } = await open();
    await shop.app.admin.query("UPDATE tickets SET status = 'cancelled' WHERE id = ?", [id]);
    await shop.payAt(shop.fake, payment.id);
    expect(await check(payment.id)).toMatchObject({ status: 'paid', problem: 'not-payable' });
    expect(await shop.statusOf(id)).toBe('cancelled');
    const staff = await shop.phone(await shop.person({ can: ['payments.read'] }));
    const list = dataOf<Shown[]>(await staff('get', '/payments?unresolved=true').expect(200));
    expect(list.map((one) => one.id)).toContain(payment.id);
    expect(list.every((one) => one.problem !== null)).toBe(true);
  });

  it('that comes late closes the second page, so nobody pays twice', async () => {
    const { id, payment: first } = await open();
    // A bank transfer that was under way while the page was already closed.
    await change(first.id, "status = 'closed', openSlot = NULL");
    const second = await started(id);
    expect(second.id).not.toBe(first.id);
    await shop.payAt(shop.fake, first.id);
    await shop.container.payments.check(first.id);
    expect(await shop.statusOf(id)).toBe('paid');
    await shop.runJobs();
    expect((await shop.read(second.id)).status).toBe('closed');
    expect(await shop.payAt(shop.fake, second.id)).toBe(false);
  });

  it('that comes late is also found without a webhook, for a week', async () => {
    const { id, payment } = await open();
    const { payments } = shop.container;
    await shop.payAt(shop.fake, payment.id);
    const closed = (ended: number, checked: number) =>
      change(
        payment.id,
        "status = 'closed', openSlot = NULL, expiresAt = ?, updatedAt = ?",
        minutesAgo(ended),
        minutesAgo(checked),
      );
    const HOUR = 60;
    // [closed this long ago, last asked this long ago]: too soon, and too late.
    for (const [ended, checked] of [
      [40, 40],
      [4 * HOUR, 2 * HOUR],
      [8 * 24 * HOUR, 30 * HOUR],
    ] as const) {
      await closed(ended, checked);
      expect(await payments.checkClosed(), `${ended} ${checked}`).toBe(0);
    }
    await closed(90, 61);
    expect(await payments.checkClosed()).toBe(1);
    expect(await shop.statusOf(id)).toBe('paid');

    const second = await open();
    await shop.payAt(shop.fake, second.payment.id);
    await change(
      second.payment.id,
      "status = 'closed', openSlot = NULL, expiresAt = ?, updatedAt = ?",
      minutesAgo(48 * HOUR),
      minutesAgo(25 * HOUR),
    );
    expect(await payments.checkClosed()).toBe(1);
    expect(await shop.statusOf(second.id)).toBe('paid');
  });

  it('that comes late is found out when the customer looks again', async () => {
    const { id, payment } = await open();
    await shop.payAt(shop.fake, payment.id);
    await change(payment.id, "status = 'closed', openSlot = NULL");
    expect(await check(payment.id)).toMatchObject({ status: 'paid', problem: null });
    expect(await shop.statusOf(id)).toBe('paid');
  });

  it('a second time for the same thing is recorded as a problem', async () => {
    const { id, payment: first } = await open();
    await change(first.id, "status = 'closed', openSlot = NULL");
    const second = await started(id);
    for (const { id } of [first, second]) {
      await shop.payAt(shop.fake, id);
      await shop.container.payments.check(id);
    }
    expect((await shop.read(first.id)).problem).toBeNull();
    expect((await shop.read(second.id)).problem).toBe('already-paid');
    expect(await shop.changesOf(id)).toEqual(['paid']);
  });

  it('stays in the audit trail, without the steps in between [ISO 8.15]', async () => {
    const { payment } = await open();
    await shop.payAt(shop.fake, payment.id);
    await check(payment.id);
    const entries = await shop.app.history({ entity: 'payments', entityId: payment.id });
    expect(entries.map(({ action, actorId }) => [action, actorId])).toEqual([
      ['create', who.id],
      ['update', who.id],
      ['update', who.id],
    ]);
    const [, opened, paid] = entries.map(({ changes }) => Object.keys(changes as object).sort());
    expect(opened).toEqual(['checkoutId', 'status']);
    expect(paid).toEqual(['paidAmount', 'paidAt', 'paidCurrency', 'status']);
  });
});

describe('payments that nobody looks after', () => {
  it('close after 30 minutes, at the provider too', async () => {
    const id = await shop.ticket(who);
    const payment = await started(id);
    await change(payment.id, 'expiresAt = ?', minutesAgo(1));
    expect(await shop.container.payments.closeExpired()).toBe(1);
    expect((await shop.read(payment.id)).status).toBe('closed');
    expect(await shop.payAt(shop.fake, payment.id)).toBe(false);
    expect((await started(id)).status).toBe('open');
  });

  it('count when they were paid in the last second', async () => {
    const id = await shop.ticket(who);
    const payment = await started(id);
    await shop.payAt(shop.fake, payment.id);
    await change(payment.id, 'expiresAt = ?', minutesAgo(1));
    await shop.container.payments.closeExpired();
    expect(await shop.read(payment.id)).toMatchObject({ status: 'paid', problem: null });
    expect(await shop.statusOf(id)).toBe('paid');
  });

  it('are closed when the provider never answered', async () => {
    vi.spyOn(shop.fake, 'createCheckout').mockRejectedValueOnce(new Error('Down'));
    const id = await shop.ticket(who);
    await shop.start(as, id).expect(503);
    const [payment] = await rowsOf(id);
    await change(payment?.id ?? '', 'expiresAt = ?', minutesAgo(1));
    await shop.container.payments.closeExpired();
    expect(await rowsOf(id)).toMatchObject([{ status: 'closed', openSlot: null }]);
  });

  it('are checked every 10 minutes, because webhooks get lost', async () => {
    const id = await shop.ticket(who);
    const payment = await started(id);
    await shop.payAt(shop.fake, payment.id);
    await shop.container.payments.checkOpen();
    expect(await shop.statusOf(id)).toBe('unpaid');
    await change(payment.id, 'createdAt = ?', minutesAgo(6));
    await shop.container.payments.checkOpen();
    expect(await shop.statusOf(id)).toBe('paid');
  });

  it('wait for the next time when the provider is down', async () => {
    const id = await shop.ticket(who);
    const payment = await started(id);
    await change(payment.id, 'expiresAt = ?', minutesAgo(1));
    const close = vi.spyOn(shop.fake, 'closeCheckout').mockRejectedValue(new Error('Down'));
    expect(await shop.container.payments.closeExpired()).toBe(0);
    expect((await shop.read(payment.id)).status).toBe('open');
    close.mockRestore();
    expect(await shop.container.payments.closeExpired()).toBe(1);
  });

  it('do not wait for others that always fail, or for a provider that is down', async () => {
    const { payments } = shop.container;
    const expired = async (provider: string) => {
      const payment = await started(await shop.ticket(who), { provider });
      await change(payment.id, 'expiresAt = ?', minutesAgo(1));
      return shop.read(payment.id);
    };
    const broken = new Set<string | null>();
    for (let count = 0; count < 10; count += 1) broken.add((await expired('fake')).checkoutId);
    const [good, other] = [await expired('fake'), await expired('other')];
    const close = shop.fake.closeCheckout.bind(shop.fake);
    vi.spyOn(shop.fake, 'closeCheckout').mockImplementation((id) =>
      broken.has(id) ? Promise.reject(new Error('Unknown status')) : close(id),
    );
    // The first ten fail, so it looks as if this provider is down. The other one goes on.
    expect(await payments.closeExpired()).toBe(1);
    expect((await shop.read(other.id)).status).toBe('closed');
    expect((await shop.read(good.id)).status).toBe('open');
    // Next time they are at the end of the line.
    expect(await payments.closeExpired()).toBe(1);
    expect((await shop.read(good.id)).status).toBe('closed');

    const mails = shop.emails.length;
    expect(await payments.reportStuck()).toBe(0);
    const overdue = 'openSlot = 1 AND expiresAt < ?';
    await shop.app.admin.query(`UPDATE payments SET expiresAt = ? WHERE ${overdue}`, [minutesAgo(61), new Date()]);
    expect(await payments.reportStuck()).toBe(10);
    await payments.reportStuck();
    const sent = shop.emails.slice(mails);
    expect(sent.map(({ subject }) => subject)).toEqual([expect.stringContaining('Some payments can not be finished')]);
    expect(sent[0]?.text).toContain('provider: fake');
    vi.restoreAllMocks();
    await payments.closeExpired();
    expect(await payments.reportStuck()).toBe(0);
  });

  it('can fail for weeks, and then still end', async () => {
    const payment = await started(await shop.ticket(who));
    await change(payment.id, 'expiresAt = ?, attempts = 1000', minutesAgo(1));
    expect(await shop.container.payments.closeExpired()).toBe(1);
    expect(await shop.read(payment.id)).toMatchObject({ status: 'closed', attempts: 1000 });
  });
});

describe('seeing payments', () => {
  it('is for the customer and for staff [ISO 5.15, 8.3]', async () => {
    const payment = await started(await shop.ticket(who));
    const stranger = await shop.phone(await shop.person());
    const staff = await shop.phone(await shop.person({ can: ['payments.read'] }));
    expect(dataOf(await as('get', `/payments/${payment.id}`).expect(200))).toEqual(payment);
    await stranger('get', `/payments/${payment.id}`).expect(404);
    await stranger('post', `/payments/${payment.id}/check`).expect(404);
    await stranger('get', '/payments').expect(403);
    await as('get', `/payments/${payment.id}/refunds`).expect(403);
    await staff('get', `/payments/${payment.id}`).expect(200);
    const [newest] = dataOf<Shown[]>(await staff('get', '/payments?limit=1').expect(200));
    expect(newest?.id).toBe(payment.id);
  });
});
