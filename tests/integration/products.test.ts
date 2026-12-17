import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Call, createTestApi, type TestApi } from '../support/api.js';

const KAPE = { name: 'Kape Barako', description: '<p>250 g</p>', price: 19950, currency: 'PHP' };

let api: TestApi;
let as: Call;
beforeAll(async () => {
  api = await createTestApi();
  as = await api.phone(await api.person({ can: ['products.write'] }));
});
afterAll(() => api.stop());

const dataOf = <T>(res: { body: unknown }) => (res.body as { data: T }).data;
const add = async (changes: object = {}) =>
  dataOf<{ id: string }>(await as('post', '/products', { ...KAPE, ...changes }).expect(201)).id;

describe('products', () => {
  it('can be added, changed and deleted', async () => {
    const id = await add();
    const shown = dataOf(await as('get', `/products/${id}`).expect(200));
    expect(shown).toMatchObject({ ...KAPE, id, image: null });
    await as('patch', `/products/${id}`, { price: 21000 }).expect(200);
    expect(dataOf(await as('get', `/products/${id}`).expect(200))).toMatchObject({ ...KAPE, price: 21000 });
    await as('delete', `/products/${id}`).expect(200);
    await as('get', `/products/${id}`).expect(404);
    await as('patch', `/products/${id}`, { price: 1 }).expect(404);
    await as('delete', `/products/${id}`).expect(404);
  });

  it('are listed newest first, page by page, and found by the start of their name', async () => {
    const ids = [await add({ name: 'Tsokolate' }), await add({ name: 'Tsaa' }), await add({ name: '100% Niyog' })];
    const first = await as('get', '/products?limit=2').expect(200);
    expect(dataOf<{ id: string }[]>(first).map(({ id }) => id)).toEqual([ids[2], ids[1]]);
    const { nextCursor } = (first.body as { meta: { nextCursor: string } }).meta;
    const second = await as('get', `/products?limit=2&cursor=${nextCursor}`).expect(200);
    expect(dataOf<{ id: string }[]>(second)[0]?.id).toBe(ids[0]);

    const find = async (search: string) =>
      dataOf<{ name: string }[]>(await as('get', '/products').query({ search }).expect(200)).map(({ name }) => name);
    expect(await find('ts')).toEqual(['Tsaa', 'Tsokolate']);
    expect(await find('100%')).toEqual(['100% Niyog']);
    expect(await find('%%')).toEqual([]);
  });

  it('are cleaned before they are saved [ISO 8.28]', async () => {
    const id = await add({
      name: '<b>Kape</b> & Gatas',
      description: '<p onclick="x()">Mainit</p><script>x()</script>',
    });
    const product = dataOf(await as('get', `/products/${id}`).expect(200));
    expect(product).toMatchObject({ name: '<b>Kape</b> & Gatas', description: '<p>Mainit</p>' });
  });

  it.each([
    ['price', 199.5],
    ['price', -1],
    ['price', '19950'],
    ['currency', 'PESO'],
    ['currency', 'php'],
    ['name', ' '],
    ['name', 'a\nb'],
    ['name', 'x'.repeat(151)],
    ['description', 'x'.repeat(10_001)],
    ['id', '019b2500-0000-7000-8000-000000000000'],
  ])('can not have this %s: %j', async (field, value) => {
    const res = await as('post', '/products', { ...KAPE, [field]: value }).expect(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(JSON.stringify(res.body)).toContain(field);
  });

  it('can be seen by everyone who is signed in', async () => {
    const visitor = await api.phone(await api.person());
    await visitor('get', '/products').expect(200);
    await visitor('post', '/products', KAPE).expect(403);
  });
});
