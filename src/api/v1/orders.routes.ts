import { z } from 'zod';
import type { Order } from '../../modules/orders/order.entity.js';
import { decodeCursor, idParams, pageQuery, toPage, UUID_CURSOR } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { paymentSchema, startPaymentBody, toPayment } from './payments.routes.js';

const orderSchema = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  status: z.enum(['unpaid', 'paid', 'cancelled', 'refunded']),
  total: z.int().describe('In the smallest unit of the currency, so 19950 is ₱199.50'),
  currency: z.string(),
  paidAt: z.date().nullable(),
  items: z.array(
    z.object({
      productId: z.uuid(),
      name: z.string(),
      price: z.int().describe('For one, when it was ordered'),
      quantity: z.int(),
    }),
  ),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const toOrder = ({ items = [], ...order }: Order) => ({ ...order, items });

const tag = 'Orders';

export const orderRoutes = [
  defineRoute({
    method: 'get',
    path: '/orders',
    summary: 'List your orders, newest first',
    tag,
    access: 'signed-in',
    query: pageQuery,
    response: z.array(orderSchema),
    paged: true,
    async handler({ query: { cursor, limit }, auth }, { orders }) {
      const rows = await orders.list({ userId: auth.userId, limit, before: decodeCursor(cursor, UUID_CURSOR) });
      const { data, nextCursor } = toPage(rows, limit, (order) => order.id);
      return { data: data.map(toOrder), nextCursor };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/orders/everyone',
    summary: 'List the orders of all customers, newest first',
    tag,
    access: { permission: 'orders.read' },
    query: pageQuery,
    response: z.array(orderSchema),
    paged: true,
    async handler({ query: { cursor, limit } }, { orders }) {
      const rows = await orders.list({ limit, before: decodeCursor(cursor, UUID_CURSOR) });
      const { data, nextCursor } = toPage(rows, limit, (order) => order.id);
      return { data: data.map(toOrder), nextCursor };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/orders/:id',
    summary: 'See one of your orders. With the permission "orders.read", any order',
    tag,
    access: 'signed-in',
    params: idParams,
    response: orderSchema,
    async handler({ params, auth }, { orders }) {
      return { data: toOrder(await orders.getFor(auth, params.id)) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/orders',
    summary: 'Order products. Pay for it afterwards with /orders/:id/payments',
    tag,
    access: 'signed-in',
    idempotent: true,
    body: z.strictObject({
      items: z
        .array(z.strictObject({ productId: z.uuid(), quantity: z.int().min(1).max(999) }))
        .min(1)
        .max(50),
    }),
    response: orderSchema,
    status: 201,
    async handler({ body, auth, newId }, { orders }) {
      await orders.create(auth.userId, body.items, newId);
      return { data: toOrder(await orders.getFor(auth, newId)), message: 'Ordered' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/orders/:id/cancel',
    summary: 'Cancel one of your orders, as long as it is not paid',
    tag,
    access: 'signed-in',
    params: idParams,
    response: orderSchema,
    async handler({ params, auth }, { orders }) {
      await orders.cancel(auth, params.id);
      return { data: toOrder(await orders.getFor(auth, params.id)), message: 'Cancelled' };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/orders/:id/payments',
    summary: 'Pay for an order: open `checkoutUrl` from the answer. Asked again, it gives the same page',
    tag,
    access: 'signed-in',
    idempotent: true,
    params: idParams,
    body: startPaymentBody,
    response: paymentSchema,
    status: 201,
    async handler({ params, body, auth, newId }, { payments }) {
      const payment = await payments.start(auth, { type: 'order', id: params.id, provider: body.provider, newId });
      return { data: toPayment(payment) };
    },
  }),
];
