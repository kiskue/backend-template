import { z } from 'zod';
import type { FilesService } from '../../modules/files/files.service.js';
import type { Product } from '../../modules/products/product.entity.js';
import { IMAGE } from '../../platform/http/upload.js';
import { decodeCursor, idParams, pageQuery, toPage, UUID_CURSOR } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { currencyField, imageSchema, lineOfText, moneyField, nothing, richText, searchField } from './fields.js';

const productSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().describe('HTML that is safe to show'),
  price: z.int().describe('In the smallest unit of the currency, so 19950 is ₱199.50'),
  currency: z.string(),
  image: imageSchema.nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
// No `.default()` in here: a PATCH would then reset every field that was left out.
const productBody = z.strictObject({
  name: lineOfText(150),
  description: richText(10_000),
  price: moneyField,
  currency: currencyField,
});

const toProduct = async (product: Product, files: FilesService) => ({
  ...product,
  image: await files.image(product.image),
});

const tag = 'Products';

export const productRoutes = [
  defineRoute({
    method: 'get',
    path: '/products',
    summary: 'List products, newest first',
    tag,
    access: 'signed-in',
    query: pageQuery.extend({ search: searchField }),
    response: z.array(productSchema),
    paged: true,
    async handler({ query: { cursor, limit, search } }, { products, files }) {
      const rows = await products.list({ search, limit, before: decodeCursor(cursor, UUID_CURSOR) });
      const { data, nextCursor } = toPage(rows, limit, (product) => product.id);
      return { data: await Promise.all(data.map((product) => toProduct(product, files))), nextCursor };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/products/:id',
    summary: 'See one product',
    tag,
    access: 'signed-in',
    params: idParams,
    response: productSchema,
    async handler({ params }, { products, files }) {
      return { data: await toProduct(await products.get(params.id), files) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/products',
    summary: 'Add a product',
    tag,
    access: { permission: 'products.write' },
    body: productBody,
    uploads: { image: IMAGE },
    response: productSchema,
    status: 201,
    async handler({ body, uploads }, { products, files }) {
      const id = await products.create(body, uploads.image);
      return { data: await toProduct(await products.get(id), files), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'patch',
    path: '/products/:id',
    summary: 'Change a product. Only what you send changes. A new image replaces the old one, null removes it',
    tag,
    access: { permission: 'products.write' },
    params: idParams,
    body: productBody.partial(),
    uploads: { image: IMAGE },
    response: productSchema,
    async handler({ params, body, uploads }, { products, files }) {
      await products.update(params.id, body, uploads.image);
      return { data: await toProduct(await products.get(params.id), files), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/products/:id',
    summary: 'Delete a product and its image',
    tag,
    access: { permission: 'products.write' },
    params: idParams,
    response: nothing,
    async handler({ params }, { products }) {
      await products.remove(params.id);
      return { data: null, message: 'Deleted' };
    },
  }),
];
