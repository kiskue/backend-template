import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Order } from '../../src/modules/orders/order.entity.js';
import { type Call, createTestApi, PASSWORD, type Person, type TestApi } from '../support/api.js';
import { createFakeExpo, newPushToken } from '../support/fake-expo.js';

type Shown = Order & { items: { productId: string; name: string; price: number; quantity: number }[] };

const expo = createFakeExpo('expo-value');
let api: TestApi;
let who: Person;
let as: Call;
let staff: Call;
let kape: string;
let tsaa: string;
beforeAll(async () => {
  const env = { PUSH_PROVIDER: 'expo', EXPO_ACCESS_TOKEN: 'expo-value' };
  api = await createTestApi(env, { parts: { fetch: expo.fetch } });
  who = await api.person();
  as = await api.phone(who);
  staff = await api.phone(await api.person({ can: ['orders.read', 'products.write'] }));
  kape = await addProduct('Kape', 19_950);
  tsaa = await addProduct('Tsaa', 5_000);
});
beforeEach(() => api.resetLimits());
afterAll(() => api.stop());

const dataOf = <T = Shown>(res: { body: unknown }) => (res.body as { data: T }).data;
const codeOf = (res: { body: unknown }) => (res.body as { code: string }).code;

async function addProduct(name: string, price: number, currency = 'PHP'): Promise<string> {
  const res = await staff('post', '/products', { name, description: '', price, currency }).expect(201);
  return dataOf<{ id: string }>(res).id;
}
const order = (items: object[], key = randomUUID(), by = as) =>
  by('post', '/orders', { items }).set('Idempotency-Key', key);
const pay = (id: string, key = randomUUID()) => as('post', `/orders/${id}/payments`, {}).set('Idempotency-Key', key);
const get = async (id: string) => dataOf(await as('get', `/orders/${id}`).expect(200));

/** An order that was paid on the test page. */
async function paidOrder(): Promise<{ id: string; paymentId: string }> {
  const { id } = dataOf(await order([{ productId: kape, quantity: 1 }]).expect(201));
  const { id: paymentId, checkoutUrl } = dataOf<{ id: string; checkoutUrl: string }>(await pay(id).expect(201));
  const [provider] = api.container.providers.all as unknown as [{ pay(id: string): Promise<boolean> }];
  expect(await provider.pay(checkoutUrl.split('/').at(-1) ?? '')).toBe(true);
  await as('post', `/payments/${paymentId}/check`).expect(200);
  return { id, paymentId };
}

describe('orders', () => {
  it('take their prices from the database, and keep them when the product changes', async () => {
    const items = [
      { productId: kape, quantity: 2 },
      { productId: tsaa, quantity: 1 },
    ];
    const made = dataOf(await order(items).expect(201));
    expect(made).toMatchObject({ userId: who.id, status: 'unpaid', total: 44_900, currency: 'PHP', paidAt: null });
    await staff('patch', `/products/${tsaa}`, { name: 'Tsaa 2', price: 9_900 }).expect(200);
    const line = (await get(made.id)).items.find(({ productId }) => productId === tsaa);
    expect(line).toEqual({ productId: tsaa, name: 'Tsaa', price: 5_000, quantity: 1 });
    await staff('patch', `/products/${tsaa}`, { name: 'Tsaa', price: 5_000 }).expect(200);
  });

  it('are made once, however often the app sends them', async () => {
    const key = randomUUID();
    const items = [{ productId: kape, quantity: 1 }];
    await Promise.all(Array.from({ length: 10 }, () => order(items, key)));
    const first = dataOf(await order(items, key).expect(201));
    const list = dataOf<Shown[]>(await as('get', '/orders').expect(200));
    expect(list.filter(({ id }) => id === first.id)).toHaveLength(1);
    expect(list[0]?.id).toBe(first.id);
    expect(codeOf(await as('post', '/orders', { items }).expect(400))).toBe('IDEMPOTENCY_KEY_MISSING');
  });

  it('are part of the copy of personal data, and stay when the account is erased [ISO 5.34]', async () => {
    const phone = await api.phone(await api.person());
    const { id } = dataOf(await order([{ productId: kape, quantity: 2 }], randomUUID(), phone).expect(201));
    const copy = await phone('post', '/me/data', { password: PASSWORD }).expect(200);
    expect(copy.body).toMatchObject({ orders: [{ id, total: 39_900, items: [{ name: 'Kape', quantity: 2 }] }] });
    await phone('post', '/me/erase', { password: PASSWORD }).expect(200);
    const all = dataOf<Shown[]>(await staff('get', '/orders/everyone').expect(200));
    expect(all.map((one) => one.id)).toContain(id);
  });

  it('refuse what can not be ordered [ISO 8.28]', async () => {
    const yen = await addProduct('Sencha', 500, 'JPY');
    const free = await addProduct('Sample', 0);
    const dear = await addProduct('Gold', 999_999_999_999);
    const cases: [object[], string][] = [
      [[], 'items'],
      [[{ productId: kape, quantity: 0 }], 'items.0.quantity'],
      [[{ productId: kape, quantity: 1.5 }], 'items.0.quantity'],
      [[{ productId: kape, quantity: 1, price: 1 }], 'items.0.price'],
      [
        [
          { productId: kape, quantity: 1 },
          { productId: randomUUID(), quantity: 1 },
        ],
        'items.1.productId',
      ],
      [
        [
          { productId: kape, quantity: 1 },
          { productId: yen, quantity: 1 },
        ],
        'items',
      ],
      [[{ productId: free, quantity: 1 }], 'items'],
      [[{ productId: dear, quantity: 2 }], 'items'],
    ];
    for (const [items, field] of cases) {
      const res = await order(items).expect(400);
      expect((res.body as { errors: { field: string }[] }).errors[0]?.field).toBe(field);
    }
  });

  it('belong to one customer. Staff can see all of them [ISO 8.3]', async () => {
    const { id } = dataOf(await order([{ productId: kape, quantity: 1 }]).expect(201));
    const stranger = await api.phone(await api.person());
    await stranger('get', `/orders/${id}`).expect(404);
    await stranger('post', `/orders/${id}/cancel`).expect(404);
    const payment = stranger('post', `/orders/${id}/payments`, {}).set('Idempotency-Key', randomUUID());
    await payment.expect(404);
    expect(dataOf<Shown[]>(await stranger('get', '/orders').expect(200))).toEqual([]);
    await stranger('get', '/orders/everyone').expect(403);
    await staff('get', `/orders/${id}`).expect(200);
    const everyone = dataOf<Shown[]>(await staff('get', '/orders/everyone?limit=1').expect(200));
    expect(everyone[0]?.id).toBe(id);
    expect(dataOf<Shown[]>(await staff('get', '/orders').expect(200))).toEqual([]);
    // Staff can look, but not cancel somebody's order.
    await staff('post', `/orders/${id}/cancel`).expect(404);
  });

  it('become paid, and then can not be paid or cancelled again', async () => {
    const { id } = await paidOrder();
    const shown = await get(id);
    expect(shown.status).toBe('paid');
    expect(shown.paidAt).not.toBeNull();
    expect(codeOf(await pay(id).expect(409))).toBe('NOT_PAYABLE');
    expect(codeOf(await as('post', `/orders/${id}/cancel`).expect(409))).toBe('NOT_CANCELLABLE');
  });

  it('that are cancelled can not be paid any more, also not on a page that is still open', async () => {
    const { id } = dataOf(await order([{ productId: kape, quantity: 1 }]).expect(201));
    const payment = dataOf<{ id: string }>(await pay(id).expect(201));
    expect(dataOf(await as('post', `/orders/${id}/cancel`).expect(200)).status).toBe('cancelled');
    await as('post', `/orders/${id}/cancel`).expect(200);
    await api.runJobs();
    expect(dataOf<{ status: string }>(await as('get', `/payments/${payment.id}`)).status).toBe('closed');
    expect(codeOf(await pay(id).expect(409))).toBe('NOT_PAYABLE');
  });

  it('become refunded when all the money went back', async () => {
    const { id, paymentId } = await paidOrder();
    const cashier = await api.phone(await api.person({ can: ['payments.refund'], mfa: true }));
    const refund = (amount: number) =>
      cashier('post', `/payments/${paymentId}/refunds`, { amount, reason: 'Broken' })
        .set('Idempotency-Key', randomUUID())
        .expect(202);
    await refund(950);
    await api.runJobs();
    expect((await get(id)).status).toBe('paid');
    await refund(19_000);
    await api.runJobs();
    expect((await get(id)).status).toBe('refunded');
  });

  it('tell the customer in the app and on the phone, where nobody can read the amount [ISO 5.14, 8.12]', async () => {
    const phone = { pushToken: newPushToken(), platform: 'ios', appVersion: '1.0.0', language: 'en' };
    await as('put', `/me/devices/${randomUUID()}`, phone).expect(200);
    const { id, paymentId } = await paidOrder();
    const cashier = await api.phone(await api.person({ can: ['payments.refund'], mfa: true }));
    const refund = cashier('post', `/payments/${paymentId}/refunds`, { amount: 19_950, reason: 'Broken' });
    await refund.set('Idempotency-Key', randomUUID()).expect(202);
    await api.runJobs();
    const titles = ['Order received', 'Payment received', 'Refund sent'];
    const pushes = expo.arrived.filter(({ data }) => data.id === id);
    expect(pushes.map(({ title, data }) => [title, data.screen])).toEqual(titles.map((title) => [title, 'order']));
    for (const { title, body } of pushes) {
      for (const secret of ['199.50', '₱', who.email, 'Person']) expect(title + body).not.toContain(secret);
    }
    const inbox = dataOf<{ title: string; text: string; target: object }[]>(await as('get', '/me/notifications'));
    const entries = inbox.slice(0, 3).reverse();
    expect(entries.map(({ title, target }) => [title, target])).toEqual(
      titles.map((title) => [title, { screen: 'order', id }]),
    );
    for (const { text } of entries) expect(text).toContain('₱199.50');
  });

  it('keep their products from being deleted', async () => {
    await order([{ productId: kape, quantity: 1 }]).expect(201);
    expect(codeOf(await staff('delete', `/products/${kape}`).expect(409))).toBe('STILL_IN_USE');
  });
});
