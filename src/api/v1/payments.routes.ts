import { z } from 'zod';
import type { Payment } from '../../modules/payments/payment.entity.js';
import { decodeCursor, idParams, pageQuery, toPage, UUID_CURSOR } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { lineOfText, moneyField } from './fields.js';

export const paymentSchema = z.object({
  id: z.uuid(),
  payable: z.object({ type: z.string(), id: z.uuid() }).describe('What it pays for, such as an order'),
  provider: z.string(),
  status: z
    .enum(['starting', 'open', 'paid', 'closed'])
    .describe(
      'open: the customer can pay at `checkoutUrl`. closed: it took too long or was replaced, so start a new one',
    ),
  amount: z.int().describe('In the smallest unit of the currency, so 19950 is ₱199.50'),
  currency: z.string(),
  checkoutUrl: z.url().nullable().describe('The page where the customer pays. Only while the payment is open'),
  expiresAt: z.date(),
  paidAt: z.date().nullable(),
  paidAmount: z.int().nullable().describe('What really arrived'),
  paidCurrency: z.string().nullable(),
  refundedAmount: z.int(),
  problem: z
    .enum(['already-paid', 'not-payable', 'wrong-amount', 'wrong-currency', 'wrong-mode'])
    .nullable()
    .describe('The money arrived, but does not pay for anything, for example because the order was paid twice'),
  resolution: z.string().nullable().describe('How staff solved the problem, when they did not refund it here'),
  createdAt: z.date(),
});

/** Every route that starts a payment takes this. There is no amount in it on purpose. */
export const startPaymentBody = z.strictObject({
  provider: z.string().max(40).optional().describe('One from /payment-providers. Not needed when there is only one'),
});

export const toPayment = ({ payableType, payableId, checkoutUrl, ...payment }: Payment) => ({
  ...payment,
  payable: { type: payableType, id: payableId },
  checkoutUrl: payment.status === 'open' ? checkoutUrl : null,
});

const refundSchema = z.object({
  id: z.uuid(),
  paymentId: z.uuid(),
  amount: z.int(),
  reason: z.string(),
  status: z.enum(['pending', 'done', 'failed']).describe('pending: the provider has not finished it yet'),
  userId: z.uuid().describe('Who asked for it'),
  createdAt: z.date(),
});

const tag = 'Payments';

export const paymentRoutes = [
  defineRoute({
    method: 'get',
    path: '/payment-providers',
    summary: 'The ways to pay. Empty when payments are switched off',
    tag,
    access: 'signed-in',
    response: z.array(z.object({ name: z.string(), title: z.string() })),
    handler: (_input, { providers }) => ({ data: providers.offered() }),
  }),

  defineRoute({
    method: 'get',
    path: '/payments',
    summary: 'List all payments, newest first',
    tag,
    access: { permission: 'payments.read' },
    query: pageQuery.extend({
      unresolved: z.stringbool().default(false).describe('true: only money that pays for nothing and was not refunded'),
    }),
    response: z.array(paymentSchema),
    paged: true,
    async handler({ query: { cursor, limit, unresolved } }, { payments }) {
      const rows = await payments.list({ limit, unresolved, before: decodeCursor(cursor, UUID_CURSOR) });
      const { data, nextCursor } = toPage(rows, limit, (payment) => payment.id);
      return { data: data.map(toPayment), nextCursor };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/payments/:id',
    summary: 'See one of your payments',
    tag,
    access: 'signed-in',
    params: idParams,
    response: paymentSchema,
    async handler({ params, auth }, { payments }) {
      return { data: toPayment(await payments.getFor(auth, params.id)) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/payments/:id/check',
    summary: 'Ask the provider whether a payment is done. Use it on the page that customers come back to',
    tag,
    access: 'signed-in',
    params: idParams,
    response: paymentSchema,
    async handler({ params, auth }, { payments }) {
      return { data: toPayment(await payments.refresh(auth, params.id)) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/payments/:id/resolve',
    summary: 'Say that a problem was solved outside this system, so the daily reminder stops',
    tag,
    access: { permission: 'payments.refund', recentMfa: true },
    params: idParams,
    body: z.strictObject({ note: lineOfText(200) }),
    response: paymentSchema,
    async handler({ params, body }, { payments }) {
      return { data: toPayment(await payments.resolve(params.id, body.note)), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/payments/:id/refunds',
    summary: 'The refunds of a payment',
    tag,
    access: { permission: 'payments.read' },
    params: idParams,
    response: z.array(refundSchema),
    async handler({ params }, { payments, refunds }) {
      const payment = await payments.get(params.id);
      return { data: await refunds.listOf(payment.id) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/payments/:id/refunds',
    summary: 'Give money back. It is sent in the background, so look at its status afterwards',
    tag,
    access: { permission: 'payments.refund', recentMfa: true },
    idempotent: true,
    params: idParams,
    body: z.strictObject({ amount: moneyField.min(1), reason: lineOfText(200) }),
    response: refundSchema,
    status: 202,
    async handler({ params, body, auth, newId }, { refunds }) {
      const refund = await refunds.start(auth, { ...body, paymentId: params.id, newId });
      return { data: refund, message: 'The refund is on its way' };
    },
  }),
];
