import { Router } from 'express';
import type { FakeProvider } from '../modules/payments/fake-provider.js';
import type { PaymentEvents } from '../modules/payments/payment-events.service.js';
import { notFound } from '../platform/errors.js';
import { html } from '../platform/html.js';
import { formatMoney } from '../platform/money.js';
import { sendPage } from './page.js';

const TITLE = 'Test payment';

/** The page where developers click "Pay" instead of paying. It only exists when PAYMENT_PROVIDERS has `fake`. */
export function fakePaymentRoutes(provider: FakeProvider, events: Pick<PaymentEvents, 'receive'>): Router {
  const router = Router();

  router.get('/:id', async (req, res) => {
    const { id } = req.params;
    const details = await provider.details(id);
    const checkout = details && (await provider.findCheckout({ reference: details.reference, id }));
    if (!checkout) throw notFound('Payment');
    const { description, amount, currency, successUrl, cancelUrl } = details;
    const lines = html`<p>No money moves here. Click Pay to see what happens after a real payment.</p>
      <p>${description}</p>
      <p class="amount">${formatMoney(amount, currency)}</p>`;
    if (checkout.status === 'open') {
      const content = html`${lines}
        <form method="post"><button>Pay</button></form>
        <a href="${cancelUrl}">Cancel</a>`;
      return sendPage(res, TITLE, content, { form: true });
    }
    const reason = checkout.status === 'paid' ? 'This is already paid.' : 'This can not be paid any more.';
    const content = html`${lines}
      <p>${reason}</p>
      <a href="${successUrl}">Back</a>`;
    sendPage(res, TITLE, content);
  });

  router.post('/:id', async (req, res) => {
    const { id } = req.params;
    const details = await provider.details(id);
    if (!details) throw notFound('Payment');
    if (!(await provider.pay(id))) return res.redirect(303, `/fake-payments/${id}`);
    await events.receive(provider.name, provider.webhook('checkout.paid', details.reference));
    res.redirect(303, details.successUrl);
  });

  return router;
}
