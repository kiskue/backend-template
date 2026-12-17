# Mobile App Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Push notifications, an inbox, and email links that open the mobile app.

**Architecture:** `notifications.tell()` saves one inbox entry per person and plans the pushes in the transaction of the change. The worker sends them through Expo, after checking once more who may still get them, and asks 15 minutes later what happened. One query decides who may get a push, and both moments use it. The links need two JSON files and a few static pages, made from settings.

**Tech Stack:** What is there already. No new package: Expo is two HTTP calls through `HttpClient`.

**Spec:** Section 19 of `docs/superpowers/specs/2026-12-16-backend-template-design.md`. The retry key for token refresh in it was built in stage 4. The app that uses all this is described in section 9 of the design in `expo-react-native-template`.

## Global Constraints

- Everything in "Global Constraints" of [the main plan](2026-12-16-backend-template.md). No git commands.
- No name, email address, amount or other personal data in a push. The types make it impossible: title and push text are plain strings, only the inbox text is a function of the data.
- Every text in English (`en`) and Filipino (`fil`).
- A push never carries a web address, only `notificationId`, `userId`, `screen` and `id`.
- With `PUSH_PROVIDER=none` (the default) the inbox works and nothing is sent anywhere.
- Expo's rules (docs.expo.dev, read on 2026-12-17): at most 100 messages in a request, receipts after 15 minutes and for 24 hours, retry 429 and 5xx with growing pauses, never retry 400. An Android push for a channel that the phone doesn't have is not shown.
- Expo repeats push tokens in its error texts. Only its error codes may reach logs, alerts or the database.
- The sample (orders) must still go away completely with `npm run remove:sample`. So nothing outside `src/modules/orders`, `src/api/v1/orders.routes.ts` and `tests/integration/orders.test.ts` may import from it.
- Only additions to `openapi/v1.json`. The app template checks its fake API against that file, so every difference from section 19 is written into section 19.

## Review Focus

1. **A phone changes hands.** The first person signed out without a connection, so their session is still open. Nothing of theirs may show on the phone once the second person is registered on it (Task 3).
2. **One bad entry in a group.** Expo refuses a whole request for one malformed token, or when two apps with different Expo projects share the server. Everyone else still gets theirs (Task 4).
3. **Expo is down for hours.** The request that caused the push isn't slowed down, and the push goes out later. Not to somebody who signed out, read it in the inbox or switched it off meanwhile (Task 4).
4. **A late "this phone is gone".** The phone got a new push token in the 15 minutes before the receipt. The new registration stays (Task 4).
5. **"Read all" with something new.** A message that arrived after the app loaded the list stays unread (Task 2).

## Shared interfaces

```ts
// src/modules/notifications/define.ts
const LANGUAGES = ['en', 'fil'] as const;
const OPTIONAL_CATEGORIES = ['orders', 'general'] as const;             // `security` can't be switched off
interface Wording<Data> { title: string; push: string; inbox: string | ((data: Data) => string) }
interface NotificationKind<Data> { category: Category; screen: string; en: Wording<Data>; fil: Wording<Data> }
function defineNotification<Data extends object = object>(kind: NotificationKind<Data>): NotificationKind<Data>;

// src/modules/notifications/notifications.service.ts, next to email()
tell<Data>(tx: EntityManager, to: string | string[], kind: NotificationKind<Data>, data: Data & { id?: string }): Promise<void>;
warn(tx: EntityManager, user: Pick<User, 'id' | 'email'>, name: SecurityName, data): Promise<void>;   // email + tell

// src/modules/notifications/push.service.ts
plan(tx: EntityManager, entryIds: string[]): Promise<void>;
send(work: { targets: { phone: string; entry: string }[] }): Promise<void>;                          // job push.send
check(work: { sent: { ticket: string; tokenHash: string }[] }): Promise<void>;   // job push.check, 15 minutes later

// src/modules/notifications/expo-client.ts
send(messages: PushMessage[]): Promise<Accepted[]>;                      // same order; { ticket } or { problem }
receipts(tickets: string[]): Promise<Map<string, string | null>>;        // null: delivered. Missing: not known
```

### Task 1: Settings

**Files:** `src/platform/config/config.ts`, `.env.example`, `tests/unit/platform/config.test.ts`, `tests/unit/project/env-example.test.ts`

**Produces:** `config.push: { accessToken?: string } | undefined`, `config.mobile: { androidApps: { packageName: string; fingerprints: string[] }[]; appleApps: string[]; storeLinks: string[] }`, `config.app.supportEmail`.

| Setting | Form |
|---|---|
| `PUSH_PROVIDER` | `none` (default) or `expo` |
| `EXPO_ACCESS_TOKEN` | Needed on every server with `expo`. Also as `EXPO_ACCESS_TOKEN_FILE` |
| `ANDROID_APPS` | `com.shop.app/14:6D:…:E5`, separated by commas, one entry per certificate |
| `APPLE_APPS` | `ABCDE12345.com.shop.app` (team ID and bundle ID), separated by commas |
| `STORE_LINKS` | `https` addresses of the app in the stores |
| `SUPPORT_EMAIL` | Who people without the app write to. Makes the page `/delete-account` |

- [x] Tests: two certificates of one app end up in one entry, in capitals; a wrong certificate, app ID or `http` store link is refused by name; a server with `expo` and no token doesn't start, a PC does; `.env.example` explains all six.

### Task 2: Inbox

**Files:** create `src/modules/notifications/{define,notification.entity,inbox.service}.ts`, `src/api/v1/notifications.routes.ts`, `tests/integration/notifications/inbox.test.ts`; change `notifications.service.ts`, `src/app/{entities,container}.ts`, `src/api/v1/index.ts`, `src/jobs/cleanup.jobs.ts`, `src/modules/users/personal-data.ts`

**Produces:** tables `notifications`, `muted_categories`, `push_devices`; `tell()`; `InboxService { list, countUnread, markRead, markAllRead, removeOld }`; the message `inbox.changed` with `{ id }`.

| Endpoint | Answer |
|---|---|
| `GET /me/notifications?language=en` | `{ id, category, title, text, target: { screen, id }, readAt, createdAt }[]`, newest first, with paging |
| `GET /me/notifications/unread-count` | `{ count }` |
| `POST /me/notifications/:id/read` | `null`. Again: no change |
| `POST /me/notifications/read-all` | `null`. Optional `upTo`: the newest entry that the app has shown |

- [x] Tests: an entry exists only when the change is saved; full text with the amount in both languages; paging; the count follows reading; `readAt` stays the first time; `read-all` with `upTo` leaves newer ones; another person's entry answers `404` and stays unread; `inbox.changed` arrives for a new entry, one read and all read, and has only an ID.
- [x] Tests: an erased account gets no new entries; entries older than 90 days are removed; a copy of personal data has the inbox, and erasing removes it.

### Task 3: Phones and choices

**Files:** create `src/modules/notifications/push-settings.service.ts`, `tests/integration/notifications/phones.test.ts`; change `notifications.routes.ts`, `container.ts`, `cleanup.jobs.ts`, `personal-data.ts`

**Produces:** `PushSettings { register, remove, choices, choose, removeOld }`.

- `PUT /me/devices/:deviceId`: `{ pushToken, platform: 'android' | 'ios', appVersion, language }`. One registration per session, per person and device ID, and per push token. What was there before under any of the three is replaced.
- The token is encrypted, with a hash next to it to find it. Its form is checked strictly, because Expo refuses a whole group for one that is malformed.
- `GET` and `PUT /me/notification-preferences`: `{ orders, general }`. What a `PUT` leaves out stays as it is, so an old app keeps working when a category is added. Off means no push. The inbox still gets it.

- [x] Tests: the same request again changes nothing; a new token replaces the old one; the second person on a phone takes the token over, and the first gets no more pushes there; two requests at once make one registration; another person's phone answers `404`; the token is not readable in the database, the audit trail or the copy of personal data; registrations of ended sessions go at night.

### Task 4: Sending

**Files:** create `src/modules/notifications/{expo-client,push.service}.ts`, `tests/support/fake-expo.ts`, `tests/integration/notifications/push.test.ts`; change `src/jobs/notifications.jobs.ts`, `container.ts`, `tests/support/{api,container}.ts` (both get a `fetch` to replace)

- `plan()` finds the phones in the transaction and adds one job per 100. `send()` looks up each phone again: session open, account active, category on, entry unread.
- Per message: `title`, `body`, `data`, `sound: 'default'`, `priority: 'high'`, `channelId` = category, `badge` = unread entries, and `tag` and `collapseId` = the entry's ID. So when a lost answer makes the worker send one twice, the phone still shows one.
- A group that is refused with `400` is sent again in two halves, until only the wrong message is left. Everything else throws, and the job runs again later.
- `DeviceNotRegistered` deletes the registration with that token. `UNAUTHORIZED`, `InvalidCredentials` and `MismatchSenderId` raise the alert `push.refused`, at most once a day.

- [x] The "done when" tests of section 19: no push after signing out, after the session was ended from another device, and after the user was disabled; sent once with two workers; nothing at all after a rollback.
- [x] Tests: 250 phones are 3 requests; one malformed token and two Expo projects in a group; `503` and then success; signed out, read or switched off while Expo was down; `DeviceNotRegistered` in the ticket and in the receipt, also with a new token meanwhile; a wrong access token alerts once and the push still goes out after it is corrected; no push token in any log line or alert.

### Task 5: The messages

**Files:** create `src/modules/notifications/security-messages.ts`, `src/modules/orders/order-messages.ts`; change `src/modules/auth/{login.service,account.service,mfa.service,password-confirmation}.ts`, `src/modules/orders/orders.service.ts`, `tests/integration/orders.test.ts`

- Security, with the emails that are already sent: new sign-in (opens `devices`), password changed, two-step sign-in changed, wrong codes, wrong passwords.
- Orders (sample): received, paid, refunded (all open `order`).

- [x] Tests: each of the five is in the inbox, comes by email, and goes to every phone that is still signed in (a password change signs the others out, and section 19 said that those get nothing, until Task 8); placing, paying and refunding an order each send one push, whose text has no name, email address or amount, while the inbox text has the amount.

### Task 6: Links that open the app

**Files:** create `src/platform/html.ts`, `src/api/{page,app-links.routes}.ts`, `tests/unit/http/app-links.test.ts`; change `src/app/http-app.ts`, `src/api/fake-payments.routes.ts`, `templates.ts` (use the shared `html` and page)

- `/.well-known/assetlinks.json` and `/.well-known/apple-app-site-association` (only the three link pages), `application/json`, no redirect. `404` without their setting.
- `/sign-up`, `/invitation`, `/reset-password`: only when `WEB_URL` is `PUBLIC_URL`. `/delete-account`: only with `SUPPORT_EMAIL`. It names the app, both ways to ask, what is deleted, and what is kept for how long, with the days from the settings. Also `/payments/:id` when `WEB_URL` is `PUBLIC_URL`, because payment providers send people there.

- [x] Tests: the exact JSON of both files; `404` for each without its setting; every page has the app's name, no `<script>` and no `<form>`, a strict CSP, and escapes the app's title; the emails lead to pages that exist when `WEB_URL` is the API.

### Task 7: Everything around it

- [x] The three tables in `migrations/20261216000000_initial.sql` (no server ever ran it), made by `db:sync`. `openapi/v1.json` by `npm run openapi`.
- [x] `docs/mobile-app.md`: setting up Expo, the links, the stores, what to do when pushes don't arrive. Additions to the guides for app and feature developers, deploying, alerts, the ISO map (5.14) and the checklist.
- [x] The differences in section 19 of the design.
- [x] `npm run check`, the sample removed in a copy, a click through the pages in a browser, and a fresh reviewer for everything that changed. (On 2026-12-17 the tests ran in four parts with fewer workers, because this PC was short of memory. The Linux run of stage 9 was not repeated.)

### Task 8: The last push to phones that a change signed out

Decided by the user on 2026-12-17, after the review: a phone that a password change, a new password with the link in an email, turning two-step sign-in on, or an admin turning it off signs out still gets the push about that change. Nothing after it.

- [x] `sessions.endAll()` returns the IDs of the sessions that it ended. `notifications.warn(tx, user, name, data, signedOut)` passes them on, and a planned push names that session, so that the worker still sends it there. The two admin actions end the sessions before they warn.
- [x] Tests: each of the four reaches both phones once, and a later message only the phone that stays signed in. Nothing reaches a phone that was signed out before, whose session had run out, or that somebody else took over before the push went out. That test fails with two broken versions of the code. The reviewer's two tests with a thief pass.
- [x] Section 19, `docs/using-the-api.md` and the README.
