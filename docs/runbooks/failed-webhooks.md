# Webhooks fail

Webhooks only make things faster. Without them, open payments and refunds are checked every 10 minutes, and slides every few seconds. So nothing is lost, and there is no reason to change anything by hand. Only one thing needs them: learning that a bank sent back a refund that was already done.

| You see | Likely reason | Do this |
|---|---|---|
| The email `Webhooks from "..." are refused` | The secret in the settings is not the one of the sender, often after changing keys | Copy the webhook secret again from the sender's dashboard to `shared/.env`, then `pm2 restart all` |
| The same email, and the secret is right | Somebody tries to fake a message | Nothing. Without the secret they can't. The log shows the address |
| The sender's dashboard shows `404` | The address is wrong, or the provider is not in `PAYMENT_PROVIDERS` | It must be `https://api.example.com/webhooks/payments/<name>`, or `/webhooks/doc-render` |
| It shows `400 WEBHOOK_NOT_VALID` | The secret is wrong. Or a proxy changes the body, so the signature doesn't match | Correct the secret. Let nginx pass the body on as it is |
| It shows timeouts or `502` | The server or nginx was down | Look at `pm2 logs`. The sender tries again |
| It shows `200`, and the order is still not paid | The worker isn't running, or its job failed | `pm2 status`, then `node dist/cli/jobs.js` |

## Check that everything arrived

1. `node dist/cli/jobs.js` lists failed jobs. After you solved the reason, run them again with `--retry all`.
2. Messages that arrived but could not be handled, for example because the provider was down, are tried again every minute for 7 days.
3. For one payment, `POST /payments/:id/check` asks the provider at once.
4. `GET /payments?unresolved=true` must be empty. If it isn't, see [payments](../payments.md#money-that-does-not-pay-for-anything).

**Never mark an order as paid in the database.** The check does it as soon as the provider says that the money is there.
