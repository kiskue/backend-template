# Adding a feature

A feature usually needs a table, an API and permissions. One command makes all of them, with tests:

```bash
npm run new:module purchase-orders              # a plural, in small letters with dashes
npm run new:module purchase-orders -- --image   # every record also gets an image
```

Then finish it:

1. Add your columns to `src/modules/purchase-orders/purchase-order.entity.ts`, and the same fields to `src/api/v1/purchase-orders.routes.ts`.
2. `npm run db:sync` makes the table in your local database, and writes the SQL file that the servers will run.
3. `npm run openapi` updates the description of the API.
4. `npm run check` runs every check and test.
5. Commit everything, including the new file in `migrations/`.

Admins can use the new API right away. Other roles need `purchase-orders.read` or `purchase-orders.write`.

## What each file does

| File | Job |
|---|---|
| `purchase-order.entity.ts` | The table |
| `purchase-orders.service.ts` | The rules, and everything that touches the database |
| `purchase-orders.routes.ts` | Who may call what, what goes in, and what comes out |
| `purchase-orders.test.ts` | Proves that it works |

Anything the routes don't list is never sent, and unknown fields in a request are refused. So a new column stays private until you add it to the routes.

## Changing a table

Change the entity and run `npm run db:sync`. It compares the code with your database and shows the differences.

| Change | What happens |
|---|---|
| New table or column | Added without a question |
| A column disappears and a similar one appears | It asks whether you renamed it, and then keeps the data. See below before you say yes |
| A table or column is gone from the code | It asks you to type its name before deleting. Deleted data can be brought back for 30 days |
| A required column without a default, or another type | It asks first, and says what happens to the rows on a server |
| Existing rows don't fit the new type | It refuses, and says how many rows don't fit |
| A `@Check` or a generated column | It refuses, because it couldn't keep them equal. Check values in the service instead |

Servers never run `db:sync`. They only run the SQL files that you committed. If one of them could change values without an error, for example round prices, production asks for its name too.

**The old version must still work with the new tables.** While a release starts, the old version is running, and you may have to go back to it. So spread these over two releases:

- **Delete:** first release a version that no longer uses the column, and delete the column in the next one.
- **Rename:** add the new column and write to both. In the next release, copy the old values with an `UPDATE` in an SQL file, read only the new column, and delete the old one after that. A rename in one step is fine on your own PC, but on a server the old version fails until the new one is live.
- **Add:** give a new column a default value, or make it `nullable`.

## Columns

- **Passwords, tokens and keys:** add `@Secret()`. The audit trail then only shows that the value changed.
- **Data about a person:** add `@Personal()`. It is masked in the audit trail.
- **A `userId`:** people may ask for a copy of their data, or erase their account. So add your table to `personalData` in `src/app/container.ts`. `src/modules/documents/documents.service.ts` shows how. A test reminds you.
- **Money:** a whole number in the smallest unit of the currency, with `transformer: wholeNumber`, next to a column for the currency. ₱199.50 is `19950` and `PHP`.
- **Moments in time:** `@Column(DATE_TIME)`. The database keeps UTC.
- **Links to other tables:** a `@Column(UUID)` and a `@ManyToOne` without `onDelete`. If the database deleted rows by itself, the audit trail would miss it.

Every create, update and delete is written to the audit trail by itself, as long as you save with `tx.save(record)` and delete with `tx.remove(record)`. For many rows use `updateMany` and `removeMany`. Other ways are refused with an error.

## Images and documents

`npm run new:module ... -- --image` adds everything for one image. To add one to an existing table, give it the same column and relation:

```ts
@Column({ ...UUID, nullable: true, unique: true })
imageId!: string | null;

@ManyToOne(() => StoredFile)
@JoinColumn({ name: 'imageId' })
image?: StoredFile | null;
```

Then one call in the service does everything:

```ts
const order = await lockById(tx, PurchaseOrder, id);
await this.files.set(tx, order, 'imageId', uploads.image); // a file replaces, null removes, undefined keeps
await tx.save(order);
```

The old file is deleted after the change is saved. When saving fails, the old file stays and the new one is cleaned up.

In the route, `uploads: { image: IMAGE }` accepts an image of up to 10 MB, and `DOCUMENT` a PDF, PPT or PPTX of up to 50 MB. Show them with `files.image(order.image)` or `files.document(...)`.

A request with a file is a form: the other fields as JSON in a part called `data`, and the file in a part of its own.

```bash
curl -X PATCH https://api.example.com/api/v1/purchase-orders/ID \
  -H "Authorization: Bearer TOKEN" \
  -F 'data={"name":"Beans"}' -F 'image=@beans.jpg'
```

The links in answers work for 10 to 15 minutes, so apps must not store them. For several images in one record, make a second table, for example `purchase_order_photos` with a `purchaseOrderId` and an `imageId`.

To show a PDF or PowerPoint file as images, see [slides.md](slides.md#slides-for-your-own-tables).

## Things that must happen once

A phone that loses its signal sends the same request again. For a comment that is harmless, but not for an order or a payment. Add `idempotent: true` to the route and give the new record the ID from `newId`:

```ts
idempotent: true,
async handler({ body, auth, newId }, { orders }) {
  await orders.create(auth.userId, body.items, newId);
```

Apps must then send an `Idempotency-Key`, and a repeated request gets the first answer again. In the service, first check whether `newId` exists already. That only happens when the server stopped right after saving it.

To let people pay for something, see [payments.md](payments.md).

## Work after the change

Emails, calls to other systems and anything slow belong in a job. It is saved together with the change, so it can't get lost, and it runs again when it fails.

```ts
// in the module
export const orderShipped = defineJob('orders.shipped', z.strictObject({ id: z.uuid() }));

// in the service, inside the transaction
await this.outbox.add(tx, orderShipped, { id: order.id });

// in src/jobs/orders.jobs.ts, then add the list to src/jobs/index.ts
export const orderHandlers = [handle(orderShipped, ({ id }, { orders }) => orders.tellCustomer(id))];
export const orderSchedules = [
  schedule('orders.remind', { cron: '0 9 * * *' }, ({ orders }) => orders.remindUnpaid()),
];
```

A job can run twice, for example after a power cut, so it must check whether its work is already done. Scheduled jobs use the time in `APP_TIMEZONE` and never run twice at once. A job that keeps failing sends an email to `ALERT_EMAIL`. `npm run jobs` lists failed jobs and runs them again.

A worker does 10 jobs at the same time. If yours calls a system that can be slow, add `{ atOnce: 3 }` as the third argument of `defineJob`. Then it can't take all the places, and emails don't wait behind it.

## Telling people something

One call puts a message in somebody's inbox and shows a push on their phones:

```ts
// in the module
export const orderShipped = defineNotification<{ courier: string }>({
  category: 'orders', // people can switch the pushes of a category off
  screen: 'order', // what a tap opens in the app, with the `id` from below, which must be a UUID
  en: {
    title: 'Order shipped',
    push: 'Your order is on its way. Tap to see it.',
    inbox: ({ courier }) => `${courier} is bringing your order.`,
  },
  fil: {
    title: 'Naipadala na ang order mo',
    push: 'Papunta na ang order mo. I-tap para makita ito.',
    inbox: ({ courier }) => `Dala na ng ${courier} ang order mo.`,
  },
});

// in the service, inside the transaction
await this.notifications.tell(tx, order.userId, orderShipped, { id: order.id, courier: 'Ben' });
```

Like a job, the message is saved together with the change. `src/app/container.ts` gives `basics.notifications` to your service, as it does for `OrdersService`.

**Never write a name, an amount or anything else about the person into `title` or `push`.** They pass through Expo, Google and Apple, and show on a locked phone. Only `inbox` gets the data, because the app loads it from this server.

For more than `orders` and `general`, add a name to `OPTIONAL_CATEGORIES` in `src/modules/notifications/define.ts`. Release the app with a channel of that name first, because Android hides a push for a channel that the app doesn't have.

For what people must know even without the app, send an email: add it to `src/modules/notifications/templates.ts`, and call `notifications.email()`. To set up pushes, see [the mobile app](mobile-app.md).

## Telling open apps at once

When something changes, the server can tell the apps of the people it concerns. Send only an ID. The app then asks the API, so a message that gets lost on a bad connection does no harm.

```ts
// in the module
export const orderChanged = defineMessage('order.changed', z.strictObject({ id: z.uuid() }));

// in the service, inside the transaction. It is sent once the change is saved
this.realtime.send(tx, [order.userId], orderChanged, { id: order.id });
```

It works the same in the API, in jobs and in commands. The person gets it on every device, whichever server process they are connected to.

Apps can also send something, for what is too frequent for a request, such as "is typing":

```ts
// in src/api/v1/chats.events.ts, then add the list to `events` in src/api/v1/index.ts
export const chatEvents = [
  defineEvent({
    name: 'chat.typing',
    access: 'signed-in',
    payload: z.strictObject({ chatId: z.uuid() }),
    handler: ({ payload, auth }, { chats }) => chats.tellOthers(payload.chatId, auth.userId),
  }),
];
```

An event goes through the same checks as a request, and a person can send 120 a minute. As with requests, the service must check that the record belongs to this person.

How apps connect is described in [using-the-api.md](using-the-api.md#live-updates). `REALTIME=off` switches sockets off.

## Changing the API

Apps on people's phones keep using the old answers for months. So within `v1` you may add endpoints and optional fields, but never remove or rename something. A check on every pull request compares the API with the `main` branch and fails when an existing app would break.

When you can't avoid it, add `src/api/v2/index.ts` with only the routes that change, and reuse the rest:

```ts
const replaced = new Set(['get /orders', 'post /orders']);
const unchanged = V1.routes.filter((route) => !replaced.has(`${route.method} ${route.path}`));
export const V2: ApiVersion<Container> = {
  name: 'v2',
  routes: [...unchanged, ...orderRoutesV2],
  events: V1.events,
};
```

Add it to `src/api/versions.ts`, and give `V1` a `deprecatedAt` and later a `sunsetAt`. Its answers then tell apps to move on, and the log shows which apps still use it.

## Removing the sample

Products, orders and documents are only there as an example. `npm run remove:sample` deletes them, their API and their tables. It first shows what it will delete and asks.
