# Payments

The template has every rule that payments need, but no real payment provider. You choose one, or several, and write one file for each. Until then you pay on a test page, where you only click "Pay".

## How a payment goes

1. The app asks to pay for an order. The price comes from your database, never from the app.
2. The server saves the payment, opens a checkout at the provider, and answers with its address.
3. The customer pays on the provider's page and comes back to `WEB_URL/payments/<id>`. When `WEB_URL` is this API, a page there asks them to go back to the app.
4. The provider calls the webhook. The server only saves that something happened.
5. The worker asks the provider what really happened, compares the amount, the currency and test or real mode, and marks the order as paid.

So neither the app, nor the page after paying, nor a webhook can mark an order as paid. Only the provider's own answer does.

| What goes wrong | What the template does |
|---|---|
| Somebody taps "Pay" twice, or the phone sends the request again | Both get the same payment, because of the [Idempotency-Key](using-the-api.md#things-that-must-happen-once) |
| Two open pages for one order | The database allows one open payment per order. The first page is closed before another opens |
| The provider's answer gets lost | The next try first looks for the checkout that was already made |
| The same webhook arrives twice, or two at the same moment | It is saved once, and the order is paid once |
| A webhook never arrives | Open payments and refunds are checked every 10 minutes |
| Nobody finishes the payment | It closes after 30 minutes |
| The money arrives after that | Closed payments are checked for another week. If the order can still be paid, it is paid then |
| One provider is down | The payments of the others go on. You get an email when a payment can't be finished for an hour |
| The bank sends a refund back days later | When the provider reports it, the refund counts as failed again, and you get an email |
| Money arrives that doesn't fit | The order isn't paid, and `ALERT_EMAIL` gets an email |

**Never let people type their card number in your app or website.** On the provider's page, your server stays outside most of the PCI DSS rules for cards. With a field of your own, all of them apply to you.

## Making something payable

Orders are the sample. For something else, for example invoices, let its service implement `Payable`. `src/modules/orders/orders.service.ts` shows all three:

```ts
export class InvoicesService implements Payable {
  async price(id, auth) { /* amount, currency and description from the database. Refuse other people's invoices */ }
  async markPaid(tx, id, { amount, currency }) { /* lock it, check it again, save it, answer 'paid' */ }
  async markRefunded(tx, id, { refunded, paid }) { /* money went back. Both are totals */ }
}
```

Then add it to `payables` in `src/app/container.ts`, and give it a route:

```ts
defineRoute({
  method: 'post',
  path: '/invoices/:id/payments',
  summary: 'Pay for an invoice',
  tag: 'Invoices',
  access: 'signed-in',
  idempotent: true,
  params: idParams,
  body: startPaymentBody,
  response: paymentSchema,
  status: 201,
  async handler({ params, body, auth, newId }, { payments }) {
    return { data: toPayment(await payments.start(auth, { ...body, type: 'invoice', id: params.id, newId })) };
  },
}),
```

## Adding a provider

1. Write `src/modules/payments/<name>-provider.ts`, with a class that implements `PaymentProvider`. The comments in `provider.ts` say what each part must do, and `fake-provider.ts` is a complete example.
2. Add it to `ADAPTERS` in `create-payments.ts`, and its keys to the settings in `src/platform/config/config.ts` and `.env.example`.
3. Set `PAYMENT_PROVIDERS=<name>`. With several, such as `one,two`, the customer chooses.
4. At the provider, enter the address of your webhook: `https://api.example.com/webhooks/payments/<name>`.

```ts
export class AcmeProvider implements PaymentProvider {
  readonly name = 'acme';
  readonly title = 'Card or e-wallet';
  private readonly http: HttpClient;

  constructor({ secretKey, webhookSecret }: { secretKey: string; webhookSecret: string }) {
    this.http = new HttpClient({ baseUrl: 'https://api.acme.com', headers: { Authorization: `Bearer ${secretKey}` } });
  }

  async createCheckout({ reference, amount, currency, successUrl }: CheckoutRequest): Promise<Checkout> {
    const answer = await this.http.send({
      method: 'POST',
      path: '/v1/checkouts',
      // The same reference again must give the same checkout.
      headers: { 'Idempotency-Key': reference },
      body: { amount, currency, metadata: { reference }, success_url: successUrl },
    });
    if (answer.status === 422) throw new PaymentRefused('This amount can not be paid this way');
    if (answer.status !== 200) throw new Error(`Acme answered ${answer.status}`);
    return toCheckout(answer.json());
  }
  // findCheckout, closeCheckout, refund, findRefund and readWebhook
}
```

Check these at your provider before you choose it:

- It accepts an idempotency key, or can find a checkout by your own reference. Without one of them, a lost answer can lead to a second payment.
- It can list the refunds of a payment, each with your own reference. Without that, a lost answer needs a person who looks.
- A checkout can be closed, and gets an end time. It refuses to close one while the customer is paying.
- Its amounts are in the smallest unit of the currency. Some providers want `199.50` instead of `19950`, so convert there.
- Webhooks are signed, and the signature includes the time.

**Test it on staging with the provider's test keys:** pay, pay in two tabs, let one run out after 30 minutes, cancel the order while the page is open, refund a part and then the rest, and pay while the worker is stopped. Every order must end up right, and every event must get a `200` in the provider's dashboard.

### Notes on two providers

These were true in December 2026, so check them again.

- **PayMongo** takes cards, GCash and QR Ph, and accepts an `Idempotency-Key`. It gives live keys only to registered businesses. It stops after 12 webhook retries and doesn't replay missed events. Two of its pages describe the webhook signature differently, so test that first.
- **Stripe's** availability page doesn't list the Philippines.

## Refunds

Staff with the permission `payments.refund` use `POST /payments/:id/refunds`, for all or a part of the money, after entering a code from their authenticator app. The worker sends it to the provider and keeps asking until it is done. It goes back in the currency in which it came. When all the money is back, the order becomes `refunded`.

Give refunds here and not on the provider's website. Otherwise your orders still say that they are paid.

## How long payments are kept

This template never deletes payments, refunds and the sample orders, also not when somebody deletes their account, because laws differ in how long you must keep them. Find out how many years it is for you, and then delete older ones with a [scheduled job](adding-a-feature.md#work-after-the-change). With a mobile app, also write the years on [the page about deleting an account](mobile-app.md#what-the-stores-ask-for).

## When something needs a person

All of these send an email to `ALERT_EMAIL`.

### Money that does not pay for anything

`GET /payments?unresolved=true` lists them, and a reminder comes every morning until the list is empty.

| `problem` | What happened | What to do |
|---|---|---|
| `already-paid` | The customer paid twice | Refund it |
| `not-payable` | The order was cancelled or changed while the customer was paying | Refund it, or agree on a new order |
| `wrong-amount`, `wrong-currency` | Something else arrived than was asked | First check your adapter, because it may read the amount wrongly. Then refund it |
| `wrong-mode` | A test payment on production, or a real one anywhere else | Check which keys the server uses |

If you solved it somewhere else, for example on the provider's website, say so with `POST /payments/:id/resolve` and a note. That ends the reminder.

### Payments that can not be finished

An hour after the end of a payment, the provider still doesn't say whether it was paid or closed. Meanwhile nobody can pay for that order in another way, because then it could be paid twice. The email has the provider and the oldest payment. Look for the reason in this order:

1. Is the provider down? Look at its status page. Then you only have to wait.
2. Did its keys change, or is it no longer in `PAYMENT_PROVIDERS`? Correct the settings, then `pm2 restart all`.
3. `pm2 logs` shows the provider's answer after "Not finished, it will be tried again".

It goes on by itself once the provider answers. `POST /payments/:id/check` asks at once.

### Refunds that take long

The provider has taken the refund, and after 3 days it is still not done. Some banks and cards need a week. Look at the provider's website whether it waits for something, such as more balance, and tell the customer. The reminder comes every morning until it is done or has failed.

### A refund that failed

The customer has not received the money. Look up the refund on the provider's website. The usual reason is too little balance. Then start a new refund, because the failed one is never sent again.

**If the email says that it is not known whether the refund was sent**, the provider gave no answer for almost a day. First look on its website. If the refund is there, the customer gets the money, so don't send another one.

### Webhooks are refused

The signature was wrong several times. If you just changed the keys, the webhook secret in the settings is probably the old one. Payments still go through meanwhile, only up to 10 minutes later. Otherwise somebody may be trying to fake a payment, which can't work without the secret.

### Stopping with a provider

Write `PAYMENT_PROVIDERS=new,old:retired`. Nobody can choose the old one any more, but its open payments finish and its old ones can be refunded. Remove it once you no longer give refunds for that time, and not earlier than 7 days after the last payment. Without it, nobody asks any more whether late money arrived.
