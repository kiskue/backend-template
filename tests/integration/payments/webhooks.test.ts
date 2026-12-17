import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentEvent } from '../../../src/modules/payments/payment.entity.js';
import { OutboxMessage } from '../../../src/platform/jobs/outbox-message.entity.js';
import type { Call, Person } from '../../support/api.js';
import { unitApp } from '../../support/http.js';
import { codeOf, createTicketShop, dataOf, type Shown, type TicketShop } from '../../support/tickets.js';

let shop: TicketShop;
let who: Person;
let as: Call;
beforeAll(async () => {
  shop = await createTicketShop();
  who = await shop.person();
  as = await shop.phone(who);
});
beforeEach(async () => {
  await shop.resetLimits();
  await shop.app.admin.query('DELETE FROM outbox_messages; DELETE FROM payment_events');
});
afterEach(() => void vi.restoreAllMocks());
afterAll(() => shop.stop());

type Webhook = ReturnType<TicketShop['fake']['webhook']>;

const post = ({ body, headers }: Webhook, provider = 'fake') =>
  request(shop.http)
    .post(`/webhooks/payments/${provider}`)
    .set('Content-Type', 'application/json')
    .set(headers as Record<string, string>)
    // As a string, because supertest would turn a buffer into JSON.
    .send(body.toString('utf8'));
const events = () => shop.container.db.getRepository(PaymentEvent).find({ order: { createdAt: 'ASC' } });
const jobs = () => shop.container.db.getRepository(OutboxMessage).find();

/** A ticket that was paid on the provider's page, while we don't know it yet. */
async function paidTicket(): Promise<{ id: string; payment: Shown }> {
  const id = await shop.ticket(who);
  const payment = dataOf(await shop.start(as, id).expect(201));
  await shop.payAt(shop.fake, payment.id);
  return { id, payment };
}

describe('a webhook', () => {
  it('is only saved, and the worker then asks the provider for the facts', async () => {
    const { id, payment } = await paidTicket();
    const find = vi.spyOn(shop.fake, 'findCheckout');
    await post(shop.fake.webhook('checkout.paid', payment.id)).expect(200);
    expect(find).not.toHaveBeenCalled();
    expect(await shop.statusOf(id)).toBe('unpaid');
    await shop.runJobs();
    expect(find).toHaveBeenCalledTimes(1);
    expect(await shop.statusOf(id)).toBe('paid');
    expect(await events()).toMatchObject([{ provider: 'fake', type: 'checkout.paid', reference: payment.id }]);
    expect((await events())[0]?.handledAt).not.toBeNull();
  });

  it('that lies about a payment changes nothing', async () => {
    const id = await shop.ticket(who);
    const payment = dataOf(await shop.start(as, id).expect(201));
    await post(shop.fake.webhook('checkout.paid', payment.id)).expect(200);
    await shop.runJobs();
    expect(await shop.statusOf(id)).toBe('unpaid');
    expect((await shop.read(payment.id)).status).toBe('open');
  });

  it('that arrives 20 times at the same moment counts once', async () => {
    const { id, payment } = await paidTicket();
    const webhook = shop.fake.webhook('checkout.paid', payment.id);
    const answers = await Promise.all(Array.from({ length: 20 }, () => post(webhook)));
    expect(answers.map((res) => res.status)).toEqual(Array(20).fill(200));
    expect(await events()).toHaveLength(1);
    expect(await jobs()).toHaveLength(1);
    await shop.runJobs();
    expect(await shop.changesOf(id)).toEqual(['paid']);
  });

  it('is refused when it is not from the provider [ISO 8.26]', async () => {
    const real = shop.fake.webhook('checkout.paid', 'some-payment');
    const signature = String(real.headers['fake-signature']);
    const copies: [string, Webhook][] = [
      ['no signature', { ...real, headers: {} }],
      ['another body', { ...real, body: Buffer.from(real.body.toString().replace('some', 'your')) }],
      ['an extra space', { ...real, body: Buffer.concat([real.body, Buffer.from(' ')]) }],
      ['another time', { ...real, headers: { 'fake-signature': signature.replace(/t=\d{9}/, 't=199999999') } }],
      ['6 minutes old', shop.fake.webhook('checkout.paid', 'some-payment', new Date(Date.now() - 360_000))],
    ];
    for (const [what, webhook] of copies) {
      const res = await post(webhook);
      expect([res.status, codeOf(res)], what).toEqual([400, 'WEBHOOK_NOT_VALID']);
      // Nothing that helps somebody who tries.
      expect(JSON.stringify(res.body), what).not.toMatch(/signature is wrong|too old/);
      await shop.resetLimits();
    }
    expect(await events()).toEqual([]);
    await post(real, 'paypal').expect(404);
  });

  it('that is refused again and again raises one alert [ISO 8.16]', async () => {
    const mails = shop.emails.length;
    const wrong = { ...shop.fake.webhook('checkout.paid', 'x'), headers: {} };
    for (let count = 0; count < 8; count += 1) await post(wrong);
    const sent = shop.emails.slice(mails);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('The webhook secret in the settings is wrong');
    // A good one is still welcome.
    await post(shop.fake.webhook('checkout.paid', 'x')).expect(200);
  });

  it('about something else is kept, but needs no work', async () => {
    const find = vi.spyOn(shop.fake, 'findCheckout');
    await post(shop.fake.webhook('payout.paid', 'not-ours')).expect(200);
    await post(shop.fake.webhook('checkout.paid', '0197a3f0-0000-7000-8000-000000000001')).expect(200);
    await shop.runJobs();
    const saved = await events();
    expect(saved.map(({ reference }) => reference)).toEqual([null, '0197a3f0-0000-7000-8000-000000000001']);
    expect(saved.every(({ handledAt }) => handledAt !== null)).toBe(true);
    expect(find).not.toHaveBeenCalled();
  });

  it('that was saved but not handled is picked up later', async () => {
    const { id, payment } = await paidTicket();
    await post(shop.fake.webhook('checkout.paid', payment.id)).expect(200);
    // As if the job was lost, or gave up because the provider was down for hours.
    await shop.app.admin.query('DELETE FROM outbox_messages');
    const { paymentEvents } = shop.container;
    expect(await paymentEvents.handleMissed()).toBe(0);
    await shop.app.admin.query('UPDATE payment_events SET createdAt = ?', [new Date(Date.now() - 61_000)]);
    const find = vi.spyOn(shop.fake, 'findCheckout').mockRejectedValueOnce(new Error('Down'));
    expect(await paymentEvents.handleMissed()).toBe(0);
    expect(await shop.statusOf(id)).toBe('unpaid');
    expect(await paymentEvents.handleMissed()).toBe(1);
    expect(find).toHaveBeenCalledTimes(2);
    expect(await shop.statusOf(id)).toBe('paid');
  });

  it('that always fails does not hold up the others, and is given up after a week', async () => {
    const broken = await Promise.all(Array.from({ length: 10 }, () => paidTicket()));
    const good = await paidTicket();
    for (const { payment } of [...broken, good]) await post(shop.fake.webhook('checkout.paid', payment.id)).expect(200);
    await shop.app.admin.query('DELETE FROM outbox_messages');
    const age = (seconds: number) =>
      shop.app.admin.query('UPDATE payment_events SET createdAt = ?, updatedAt = updatedAt', [
        new Date(Date.now() - seconds * 1000),
      ]);
    await age(61);
    const find = shop.fake.findCheckout.bind(shop.fake);
    const spy = vi
      .spyOn(shop.fake, 'findCheckout')
      .mockImplementation((lookup) =>
        lookup.reference === good.payment.id ? find(lookup) : Promise.reject(new Error('Unknown status')),
      );
    const { paymentEvents } = shop.container;
    expect(await paymentEvents.handleMissed()).toBe(0);
    expect(await paymentEvents.handleMissed()).toBe(1);
    expect(await shop.statusOf(good.id)).toBe('paid');
    await age(8 * 86_400);
    spy.mockClear();
    expect(await paymentEvents.handleMissed()).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('is forgotten after 90 days [ISO 8.10]', async () => {
    await post(shop.fake.webhook('a', 'x')).expect(200);
    await post(shop.fake.webhook('b', 'x')).expect(200);
    await post(shop.fake.webhook('c', 'x')).expect(200);
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    const set = 'UPDATE payment_events SET handledAt = ?, createdAt = ? WHERE type = ?';
    await shop.app.admin.query(set, [daysAgo(91), daysAgo(91), 'a']);
    await shop.app.admin.query(set, [daysAgo(89), daysAgo(89), 'b']);
    await shop.app.admin.query(set, [null, daysAgo(200), 'c']);
    expect(await shop.container.paymentEvents.removeOld()).toBe(2);
    expect((await events()).map(({ type }) => type)).toEqual(['b']);
  });
});

describe('the test payment page', () => {
  const open = async () => {
    const id = await shop.ticket(who);
    const payment = dataOf(await shop.start(as, id).expect(201));
    return { id, payment, path: new URL(payment.checkoutUrl ?? '').pathname };
  };

  it('shows the price, and pays with one click', async () => {
    const { id, payment, path } = await open();
    const page = await request(shop.http).get(path).expect(200).expect('Content-Type', /html/);
    expect(page.text).toContain('₱199.50');
    expect(page.text).toContain('Ticket &lt;1&gt;');
    expect(page.text).toContain(`href="https://app.test/payments/${payment.id}?cancelled=1"`);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    const paid = await request(shop.http).post(path).expect(303);
    expect(paid.headers.location).toBe(`https://app.test/payments/${payment.id}`);
    await shop.runJobs();
    expect(await shop.statusOf(id)).toBe('paid');
    expect((await request(shop.http).get(path).expect(200)).text).toContain('already paid');
    await request(shop.http).post(path).expect(303);
    await shop.runJobs();
    expect(await shop.changesOf(id)).toEqual(['paid']);
  });

  it('says when it is too late', async () => {
    const { payment, path } = await open();
    await shop.container.payments.close(payment.id);
    expect((await request(shop.http).get(path).expect(200)).text).toContain('can not be paid any more');
    expect((await request(shop.http).post(path).expect(303)).headers.location).toBe(path);
    await request(shop.http).get('/fake-payments/unknown').expect(404);
    await request(shop.http).post('/fake-payments/unknown').expect(404);
  });

  it('does not exist without the fake provider', async () => {
    await request(unitApp()).get('/fake-payments/x').expect(404);
  });
});
