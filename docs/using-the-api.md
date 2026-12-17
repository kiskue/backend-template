# Using the API from your apps

For whoever builds the web front end or the mobile app. Every endpoint is listed at `/docs/v1`. The file `openapi/v1.json` has the same list, and tools can make the types for your app from it.

## Every request

Send `X-Client: my-app/1.2.0` with your app's name and version. The server's log then shows which versions are still in use.

```jsonc
// It worked
{ "success": true, "message": "OK", "data": { "id": "..." }, "meta": { "nextCursor": "..." } }
// It didn't
{ "success": false, "message": "Some fields are not valid", "code": "VALIDATION_FAILED", "error": {},
  "errors": [{ "field": "price", "message": "..." }], "requestId": "..." }
```

`message` is for people and can change. In your code, look only at `code`. Show the `requestId` when something fails, because it leads to the right line in the server's log.

| Code | What your app does |
|---|---|
| `TOKEN_EXPIRED` | Refresh the login once, then send the request again |
| `SESSION_ENDED`, `TOKEN_INVALID`, `UNAUTHENTICATED` | Show the sign-in screen |
| `MFA_SETUP_REQUIRED` | Show the screen that sets up two-step sign-in |
| `MFA_REQUIRED` | Ask for a code, send it to `/me/mfa/check`, then send the request again |
| `CSRF_TOKEN_INVALID` | Web only. Get a new `csrfToken` from `/me`, then send the request again |
| `VALIDATION_FAILED` | Show each entry of `errors` next to its field |
| `API_VERSION_RETIRED` | Ask the person to update the app |
| `RATE_LIMITED` | Wait for the number of seconds in the `Retry-After` header |
| `SERVICE_UNAVAILABLE` | Try again a little later |

## Signing in

`POST /auth/login` answers `signed-in`, or `code-needed` with a `challenge`. In the second case, ask for the code from the authenticator app and send both to `/auth/login/code`.

Sign in once and then refresh. After 100 sign-ins in an hour an account gets `RATE_LIMITED`, also with the right password. One person can have 50 sessions, and the next sign-in ends the oldest one.

**Web.** Send every request with `credentials: 'include'`. The login is in cookies that scripts can't read. Send the `csrfToken` from the answer as `X-CSRF-Token` with everything except `GET`. After a page reload, `/me` gives it again. Two things must be true on the server:

- The address of the front end is in `WEB_ORIGINS`.
- Front end and API share a domain, such as `app.example.com` and `api.example.com`. Otherwise browsers don't send the cookies.

**Mobile.** Add `"client": "mobile"` when signing in. The answer then has both tokens. Keep the `refreshToken` in the secure storage of the phone (Keychain or Keystore), and send the `accessToken` as `Authorization: Bearer ...`.

**Refreshing.** The access token works for 10 minutes. `POST /auth/refresh` gives a new one, and each refresh token works once. If an old one is used again, the server takes it for stolen and ends the session. So a mobile app must:

1. Refresh once at a time, even when several requests fail together.
2. Make a new `retryKey` (32 random bytes as base64url) and save it before it sends the refresh.
3. When no answer comes within about 5 seconds, send the same token with the same key again. It gets the same answer.

**Signing out.** Send `POST /auth/logout`, from a mobile app with the `refreshToken` in the body. Delete the tokens on the phone even when no answer comes.

## Links in emails

Three emails have a link with a secret after `#token=`. Your website needs a page for each, and a mobile app can open them itself once [the server knows it](mobile-app.md#links-in-emails).

| Link | Ask for | Then send it with the `token` to |
|---|---|---|
| `/sign-up#token=...` | `name` and `password` | `POST /auth/sign-up/complete` |
| `/invitation#token=...` | `password` | `POST /auth/invitation/accept` |
| `/reset-password#token=...` | `password` | `POST /auth/reset-password`. Afterwards the person signs in |

The first two also sign the person in, so a mobile app adds `"client": "mobile"`. A link works once and for a limited time. Never write the token into a log, and on the web take it out of the address with `history.replaceState` as soon as the page has read it. If somebody else is signed in on this device, ask before you sign them out.

## Lists

Lists come in pages of 20, or up to 100 with `?limit=`. Send `meta.nextCursor` as `?cursor=` to get the next page. On the last page it is `null`.

## Things that must happen once

Orders, payments and refunds need an `Idempotency-Key` header, because a phone can lose its signal after the server did the work. Use a random value, such as a UUID. Make it when the form opens, and send the same one until you get an answer:

| Answer | What your app does |
|---|---|
| It worked | Done. The next form gets a new key |
| None, `REQUEST_IN_PROGRESS`, `IN_PROGRESS` or `SERVICE_UNAVAILABLE` | Wait for the seconds in `Retry-After`, or 2, and send the same request with the same key |
| Another error, such as `VALIDATION_FAILED` | Let the person correct it, and send it with the same key |
| `IDEMPOTENCY_KEY_REUSED` | The key belongs to another request. Make a new one only when the person really wants a second order |

However often you send it, it happens once, and you get the first answer again.

## Payments

1. `POST /orders/:id/payments` answers with a `checkoutUrl`. If `GET /payment-providers` has more than one entry, let the person choose and send its `name` as `provider`.
2. Open that address: on the web in the same tab, and in a mobile app in the system browser, never in a web view.
3. Afterwards the provider opens `/payments/<id>` on your website, so make that page. Without a website, the server has one that asks people to go back to your app. That page opening means nothing yet. Call `POST /payments/:id/check` and show the `status`.
4. While it is still `open`, show "We are waiting for your payment" and check again every 5 seconds. Some ways to pay take minutes. If it comes back with `?cancelled=1`, offer to pay again.

Starting again is always safe: it gives the same page while that one is open, and a new one after it has closed. On your own PC, the page is a test page where you click "Pay".

## The person's own data

| Endpoint | Does |
|---|---|
| `POST /me/data` | A file with everything that is stored about this person. Links to their files in it work for 10 minutes |
| `POST /me/erase` | Deletes the account. This can't be undone |

Both need the `password`, and a `code` when two-step sign-in is on. Put them in the settings screen of your app: Apple and Google only accept apps in which people can delete their account.

## Files

Send a form with the other fields as JSON in a part called `data`, and the file in its own part. Images can be up to 10 MB, and PDF, PPT and PPTX files up to 50 MB. One person can send 2 GB a day, and then gets `RATE_LIMITED`.

When you change a record, a new file replaces the old one, `null` in `data` removes it, and leaving it out keeps it.

Links to files work for 10 to 15 minutes. Don't store them. Ask for the record again instead.

PDF and PowerPoint files can also be shown as images, one for each page. See [slides.md](slides.md#showing-slides).

## Inbox and pushes

Everyone has an inbox, on the web too. `GET /me/notifications?language=fil` gives the messages in Filipino, and without `language` in English. The server deletes them after 90 days.

Each one has a `target` with the screen that a tap opens and the ID of what to show there. The server sends `order`, `devices` and `inbox`. When your app doesn't know a screen, open the inbox, because a newer server can have more.

- **Number on the icon:** `GET /me/notifications/unread-count`
- **Opened one:** `POST /me/notifications/:id/read`
- **"Read all":** `POST /me/notifications/read-all` with `upTo`, the ID of the newest message that your app shows. One that arrived a moment ago then stays unread.

**Pushes** need a mobile app made with Expo, and [a server that is set up for them](mobile-app.md#pushes):

1. On Android, first create the channels `orders`, `security` and `general`. A push for a channel that doesn't exist is never shown.
2. Make a random UUID once, and keep it until the app is removed. Send `PUT /me/devices/<that UUID>` with `pushToken`, `platform` (`android` or `ios`), `appVersion` and `language` (`en` or `fil`): after every sign-in, whenever one of these changes, and **at every start of the app** while somebody is signed in. That brings the pushes back if the server has lost or given away the registration.
3. A push has `notificationId`, `userId`, `screen` and `id` in its `data`. When somebody taps it, compare `userId` with the person who is signed in. If it is the same, mark the message as read and open the screen. Otherwise only open the app.
4. `GET` and `PUT /me/notification-preferences` are for the switches in your settings screen, such as `{ "orders": true, "general": false }`. Switched off means no push. The inbox still gets the message, and pushes about security always arrive.

Signing out also stops the pushes on that phone. To stop them without signing out, send `DELETE /me/devices/<that UUID>`. Only a phone that a new password or a change to two-step sign-in signs out gets one last push about that, so that the person hears about it even when somebody else made the change. Step 3 already handles it: nobody is signed in, so a tap only opens the app.

## Live updates

With a socket, the server tells your app at once when something changed. A message has only an ID, and your app then asks the API. Anything can get lost while a phone has no signal, so load the screen again after every connect.

```ts
import { io } from 'socket.io-client';

const socket = io('https://api.example.com/v1', {
  transports: ['websocket'],
  // Mobile only, and asked again for every connection. Browsers send their cookie.
  auth: (send) => void currentToken().then((token) => send({ token })),
});

socket.on('connect', () => reloadScreen());
socket.on('order.changed', ({ id }) => reloadOrder(id));
socket.on('inbox.changed', () => reloadInboxAndNumber());
socket.on('connect_error', async (error) => {
  if (socket.active) return; // Only the network. The library tries again by itself.
  if (error.data?.code !== 'TOKEN_EXPIRED') return;
  await refreshLogin();
  socket.connect();
});
```

The server closes a socket when its access token expires, so every 10 minutes. The library connects again within a second or two, and the code above takes care of the new token. After signing out, call `socket.disconnect()`.
