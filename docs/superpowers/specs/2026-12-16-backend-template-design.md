# Backend template: plan

**Status:** approved on 2026-12-16 with MySQL, Redis required, no built-in payment provider and no multi-client support. The database sync command (section 5) was added with the approval. Section 19, additions for the mobile app, was added later that day with the approval of the app's plan, and built on 2026-12-17.
**Date:** 2026-12-16

A backend you copy to start any new project. It uses Node.js, Express and TypeScript, and comes with login, permissions, payment rules, uploads, audit trail, scheduled jobs, realtime and API versioning already built and tested. Both your web front ends and your mobile apps can use it.

## 1. Decisions that are yours

I picked a default for each. Change any of them before you approve.

| # | Decision | My pick | Why | Change it if |
|---|---|---|---|---|
| 1 | Database | MySQL 8.4 LTS | The team's existing backends all use MySQL | New projects should use PostgreSQL |
| 2 | Payment provider | None built in. Each project plugs in its own, and every payment is idempotent | Confirmed with the approval | You want one provider ready to use from the start |
| 3 | Redis (or Valkey, its open-source fork) on every server | Required | Jobs, rate limits and realtime need it as soon as there is more than one process. None of your three backends uses it today | A server can't run it |
| 4 | Many clients in one database (multi-tenant) | Not included | It adds a client check to every query | New projects will serve several clients from one database, as one of the team's APIs does. This is hard to add later |

## 2. Where each request is covered

| You asked for | Section |
|---|---|
| Express, TypeScript, Passport JWT RS256, argon2id | 4, 7 |
| CSRF double-submit, helmet, rate limiting, XSS sanitization | 8 |
| Audit trail for every create, update and delete, with sensitive data removed | 9 |
| Image upload that deletes the old file when the same record is edited | 10 |
| Payment best practices, idempotency on every payment | 11 |
| Cron jobs | 12 |
| Sockets for realtime | 13 |
| A standard way to add a table for a new feature, and a command that asks before deleting | 5 |
| CI/CD that always goes dev, staging, prod | 16 |
| Reusable for any project | 3, 5, 17 |
| API versioning | 6 |
| ISO 27001 | 15 |
| Doc Render API | 14 |
| What the mobile app needs: push notifications, inbox, email links, retry key | 19 |

## 3. Approaches considered

**Shape of the template**

| Option | Good | Bad |
|---|---|---|
| **A. One project you copy (my pick)** | Simple. You own all the code | Later fixes must be copied into older projects by hand |
| B. Shared packages every project installs | One fix reaches every project | Needs a private registry and release work from day one |
| C. NestJS, like one of the team's backends | More structure built in | You asked for Express |

Modules stay strictly separated, so A can become B later.

**Database library**

| Option | Finding |
|---|---|
| **TypeORM 1.1 (my pick)** | Already used in one of the team's backends. Its change hooks run inside the same transaction as the change, which is what an automatic audit trail needs (tested, section 9) |
| Prisma | Version 7 is stable, but 8 is a rewrite at release-candidate stage where MySQL is only early access. A plain install today mixes an 8.0 release candidate with the 7.x client |
| Drizzle | Version 1.0 is still a release candidate |

## 4. Stack

Versions are what npm resolves today when anything younger than 7 days is skipped. That set has 311 production packages and **0 known vulnerabilities** (`npm audit`, 2026-12-16).

| Part | Choice | Note |
|---|---|---|
| Runtime | Node.js 26 LTS, also tested on 24 | 24, which you have, moved to maintenance in October 2026 and is supported until April 2028 |
| Language | TypeScript 6.0, strict | TypeScript 7 is out, but `typescript-eslint` doesn't accept it yet |
| Framework | Express 5.3 | |
| Login | Passport 0.7 and `passport-jwt` 4.0 | `passport-jwt` was last released in December 2022. It has no known vulnerabilities, but I'll keep it in one file so it can be replaced |
| Password hashing | argon2id built into Node | No extra package. Output matches the official RFC 9106 test vector |
| Validation | Zod 4 | Also generates the API docs |
| Database | MySQL 8.4 LTS, TypeORM 1.1, mysql2 3 | MySQL 8.0 reached end of life in April 2026 |
| Jobs | BullMQ 6 on Redis or Valkey | |
| Realtime | Socket.IO 4.8 | |
| Uploads | Multer 2.5, file-type 22, sharp 0.35 | |
| File storage | Server disk, or any S3-compatible service | Not MinIO: its free edition was archived in 2026 |
| Logs, email | Pino 10, Nodemailer 10 | |
| Tests | Vitest 5, Supertest, Testcontainers | Tests run against real MySQL and Redis in Docker |

## 5. Project layout

```
src/
  api/v1/          routes, request and response schemas for version 1
  modules/         business logic, with no knowledge of API versions
    auth  users  roles  files  audit  payments  notifications
    slides         optional, uses the Doc Render API
    products  orders  documents    samples, to copy and then delete
  platform/        config, database, http, security, jobs, realtime, storage, logging
  main-api.ts      starts the API and sockets
  main-worker.ts   starts background and scheduled jobs
migrations/  openapi/  tests/  scripts/  docs/  .github/workflows/
ecosystem.config.cjs   Dockerfile   compose.yaml
```

- Payments, realtime, slides and virus scanning can each be switched off in `.env`, and then need no other settings. Without a payment provider, payments are refused with `503`. Without Doc Render, slides answer `off`.
- `npm run setup` creates the RSA keys, random secrets, `.env` and the first admin.
- Settings are checked at startup. In production the app refuses to start with development defaults, the fake payment provider, or no proxy setting.

### Adding a feature with a new table

1. Run `npm run new:module invoices`. It makes a table, routes, permissions and tests under that name.
2. Describe the table in the module's entity file.
3. Run `npm run db:sync` on your PC. It creates the table and saves the change as an SQL file in `migrations/`.
4. Open a pull request. CI builds an empty database from all the SQL files and fails if the code and the files don't match.
5. After merging, the same SQL file runs on dev, then staging, then prod (section 16). Nobody changes those databases by hand.

### Changing tables and columns

`npm run db:sync` compares the code with the database and shows every difference before changing anything.

| Difference | What happens |
|---|---|
| New table, column or index | Added |
| Column made larger or optional | Changed in place, data kept |
| Column made smaller, required, or given another type | Asks first. When rows don't fit, it refuses and says how many |
| A type where MySQL rounds or cuts values without an error, such as fewer decimals | Asks first, and production asks for the column's name too |
| One column or table gone and a similar one new | Asks if it was renamed. A rename keeps the data, and it warns that the version on a server fails until the new one is live |
| Another way to compare text, or another order of columns in an index | Found too. TypeORM itself doesn't notice these |
| `@Check` and generated columns | Refused with an explanation, because TypeORM can't keep them equal in MySQL |
| Column or table no longer in the code | Asks first, and shows how many rows would be lost. You must type its name to delete it. Anything else keeps it |

- **Deleted data is kept for 30 days** in a separate `app_trash` schema, in case the answer was wrong.
- **On dev, staging and prod** `db:sync` only reports differences. Changes there come from the saved SQL files, through `npm run db:migrate`.
- **Nobody there to answer** (CI or a deploy script): deletions are refused unless that exact name is passed as an option.
- A new required column without a default is always asked about, also when your own table is empty. On a server that has rows, MySQL would silently fill them with empty values, or stop halfway when the column must point to another table.
- **When rows on production don't fit**, the deploy stops and continues where it was after a small SQL file has repaired them. A change of rows is saved together with the note that it ran, so it never happens twice.
- **A database belongs to one project and one environment.** It remembers their names, and the app and every command refuse all others. So two projects on one MySQL server can't take over each other's tables or logins by accident.
- **Delete in a later release.** First ship code that no longer uses the column, then delete it. That way going back one release still works.
- Both commands use their own database login. The running app's login can't create, change or delete tables.
- Who changed what, and when, is recorded.

TypeORM's built-in sync isn't used. Its MySQL driver deletes and recreates a column when its type or length changes, which would erase the data.

## 6. API versioning and conventions

**Versioning**

- The version is in the path: `/api/v1/...`, as in the team's existing backends.
- Business logic has no version in it. A `v2` contains only the endpoints that changed and reuses the rest of `v1`.
- **Needs a new version:** removing or renaming a field, changing its type or meaning, making an optional input required, changing an error code.
- **Doesn't need one:** new endpoints and new optional fields.
- Each version has its own OpenAPI file in the repo. CI compares it with the main branch and fails if a change would break that version.
- **Retiring a version:** responses first carry the standard `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) headers, and the server records which apps still call it. After the sunset date it answers `410` with code `API_VERSION_RETIRED`, so old mobile builds can show "please update".
- Sockets use a `/v1` namespace. Health checks, public keys and webhook addresses have no version, because outside services store those addresses.

**Responses** use the format from your Doc Render API, so all your services look the same:

```json
{ "success": true,  "message": "...", "data": {} }
{ "success": false, "message": "...", "code": "ERROR_CODE", "error": {}, "requestId": "..." }
```

Validation errors add `errors: [{ "field", "message" }]`. Lists use cursor paging with at most 100 items.

## 7. Login and access

- **Sign-up** is a setting per project: invite only (the default) or open. Open sign-up needs a confirmed email. New accounts get the basic `user` role.
- **Forgot password:** an emailed link that works once, lasts 30 minutes and ends every session. Sign-up, login and reset give the same answer whether or not the account exists.
- **Access token:** RS256 JWT, valid 10 minutes. The algorithm, issuer and audience are fixed on the server. Public keys are published at `/.well-known/jwks.json`, and two keys can be valid at once so keys can be rotated without logging anyone out.
- **Refresh token:** used once, valid up to 30 days, and not stored at all. Each one is derived from a server secret, so an app that retries within 10 seconds after a dropped connection gets the same new token again. Using an old token after that ends the session and logs a security event. A mobile app can also send a retry key, see section 19.
- **Web and mobile:** web gets HttpOnly cookies plus CSRF protection. Mobile sends a Bearer token. A request that carries both is rejected.
- **Web front ends must share a parent domain with the API**, such as `app.example.com` and `api.example.com`, or forward `/api` through their own domain. Safari blocks login cookies between unrelated domains.
- Logout, password change and bans work immediately, because each request checks that the session is still active.
- **An account that is enabled again** gets a link to choose a new password. The old one stays useless, because a thief may know it.
- **Guessing is limited** for one account to 5 wrong passwords in 15 minutes from one address and 100 an hour from all, and for codes to 5 in 15 minutes, 20 a day and 60 a week. Sign-ins with the right password are limited to 100 an hour, and one person can have 50 sessions.
- **Passwords** follow NIST SP 800-63B-4: at least 15 characters, with common and leaked passwords refused. There are no "one capital, one symbol" rules and no forced changes. A project can lower the minimum to 8 only if MFA is required for everyone.
- **MFA:** authenticator app plus recovery codes. Required for admins and for any role that can refund, change roles or export. Those actions also need an MFA check from the last 5 minutes.
- **Permissions:** roles hold permissions, and everything is denied by default. A route that declares no permission fails the tests.
- **Ownership:** queries are limited to what the user may see, so changing an ID in the URL never returns someone else's record.

## 8. Security controls

Checked against the OWASP Top 10:2025 and ASVS 5.

| Area | How |
|---|---|
| CSRF | Double-submit token that is signed and tied to the session. OWASP recommends this form and discourages the plain one. `Sec-Fetch-Site` and `Origin` are checked too |
| XSS | Every field has a strict schema. Rich-text fields go through `sanitize-html`. Responses are JSON with `nosniff` and a strict content policy |
| Headers | helmet, plus an explicit list of allowed origins for CORS |
| Rate limits | Shared through Redis. Strict per account, looser per IP, because mobile carriers put many users behind one address |
| Real client address | The proxy setting is required in production. A wrong value makes every user look like one address |
| SQL injection | Parameterised queries only. Raw SQL is blocked by a lint rule outside one folder |
| Extra or leaked fields | Unknown input fields are rejected. Responses only contain fields listed in their schema |
| Connections to MySQL and Redis on another server | TLS is required, and the certificate must be the one of that server |
| Outbound calls | Each outside service has a client that reaches only that one server, with a time limit and without following redirects. Jobs try again later |
| Errors | One handler, no stack traces, and a check that fails always denies |
| Redis down | Sessions are checked in MySQL. Login and new payments answer `503`. Webhooks are still saved in MySQL and handled later. Other routes keep working. The API emails the alert itself, because the worker needs Redis |
| Packages | Exact versions, 7-day wait on new releases, install scripts blocked unless allowed, `npm audit`, secret scan and CodeQL in CI. A serious vulnerability stops a release when it is in what runs on a server. In a tool it only gives a warning, because the fix may still be waiting for its 7 days |

**One change from the usual list:** I won't add a global "clean all input" XSS middleware. The common package, `xss-clean`, is deprecated, and cleaning everything damages passwords and names like `O'Brien`. Cleaning per field gives the protection without the damage.

## 9. Audit trail

I tested automatic logging with TypeORM 1.1.4 on an in-memory database:

| Change | Logged? |
|---|---|
| Create, edit or delete through the normal path | Yes: who, what, old and new values, with the password hidden |
| Change that fails and rolls back | No row, which is correct: the log is saved together with the change |
| Bulk update or delete | Only partly: no record ID and no old values |
| Raw SQL | No |
| Rows the database deletes by itself (cascades) | No. Deleting a role removed it from two users, and only the role's deletion was logged |

So the template closes those gaps:

- Bulk and raw writes are blocked except through one helper that reads the affected rows first. A lint rule and a test enforce this.
- Cascading foreign keys aren't allowed. A test checks the database for them.

Changes typed directly into a database tool such as MySQL Workbench are **not** logged. That would need database triggers, which I've left out.

- **Each entry holds:** time (UTC), actor (user, job or webhook), action, record type and ID, old and new values, IP, device, request ID and API version.
- **Sanitized:** secret fields are recorded only as "changed". Personal data is masked. A test fails if a column named like a password, token, OTP or card isn't marked.
- **Protected:** entries live in a separate `app_audit` schema where the login of the app can add and read but not edit or delete. Somebody who breaks into the server finds the passwords of the other logins too, so this alone is not enough. An hourly signed digest, which is also written to the log, reveals tampering.
- **Also logged:** logins and failures, MFA changes, refused access, exports, payment events, admin actions and views of sensitive records.
- **Kept for 12 months** by default, which is the PCI DSS minimum. Older entries are removed by one job with its own database login, which the API never uses. The digest allows for this expiry.

## 10. Images and files

The database holds only file details, never the image itself.

**What happens on an edit to the same record**

| The edit sends | Result |
|---|---|
| A new image | New file is saved, the record switches to it, then the old file is deleted |
| The same image again | Nothing is stored. The current file stays |
| No image field | The current image stays |
| `image: null` | The image is removed and its file deleted |
| Anything, but the save fails | The old image stays and the new upload is cleaned up |
| The record is deleted | Its files are deleted too |

- The old file is deleted only after the database save succeeds. Deleting it first could lose both images if something fails.
- The record is locked during the switch, so two edits at once can't leave a stray file. Failed deletions are retried.
- A nightly job removes files nothing points to. It skips files newer than 24 hours, so it can't delete one that is still being saved. It also looks in columns that the code no longer uses and in the trash, so that going back still finds the files.
- **So that nobody fills the disk:** one person can send 2 GB a day, uploads stop when less than 2 GB is free, and an email comes below 5 GB.
- **Images:** JPEG, PNG, WebP or AVIF, up to 10 MB. The real type is read from the file's contents. Images are re-encoded to WebP at up to 2048 px, which saves space, removes GPS data and drops hidden code.
- **Documents:** PDF, PPT and PPTX up to 50 MB, with optional ClamAV virus scanning.
- File names are random. Files are private by default and opened through links that expire after 10 to 15 minutes. Slides from Doc Render are the exception: that service sets 6 hours.

## 11. Payments

No payment provider is built in. Each project plugs in its own by writing one adapter that can start a checkout, close one, look up a payment by our reference, refund, look up a refund, and verify a webhook. A project can turn on one provider or several. With several, the customer picks one at checkout.

A fake provider is included for development and tests. Production refuses it.

**Idempotency rules, for every payment and refund with any provider**

| Rule | What it prevents |
|---|---|
| Starting a payment or refund needs an `Idempotency-Key`. Without one it is refused (`400`) | Double taps and automatic retries |
| Same key and same request returns the first answer again. Same key with a different request is refused (`422`). If the first is still running, the answer is `409` | A retry creating a second payment |
| Keys are saved in our own database with the payment and never expire | Providers that ignore keys or forget them after a day |
| One open payment per order, enforced by the database. Starting again returns the same checkout. Switching provider closes the first one before opening another | Paying one order twice through two checkouts |
| After a timeout, the server looks the payment up by our own reference before trying again | A second charge when the first worked but the answer was lost |
| Each provider event is stored once, under its unique ID | The same webhook arriving twice |
| An order is marked paid once, under a lock | Two webhooks at the same moment |
| Money that arrives for an order already paid or closed is recorded and flagged for refund | Extra payments going unnoticed |

**Flow**

1. The app asks to pay for an order. The price comes from your database, never from the request.
2. The server saves the payment, then opens a checkout at the provider with our payment ID as the reference.
3. The customer pays on the provider's own page. Card details never reach your server, which normally keeps you on the shortest PCI DSS self-assessment (SAQ A). Reaching the "success" page never marks anything as paid.
4. The provider calls the webhook. The signature is checked against the raw body, the event is stored, and the server answers at once.
5. A background job asks the provider for the real status, compares amount, currency and live/test mode, then marks the order paid.
6. Every minute the worker picks up stored events that weren't handled. Every 10 minutes it checks payments and refunds that are still pending, and for a week also payments that were closed, because money can arrive late. Webhooks can get lost, so they are never the only source. Each provider has its own line, so one that is down doesn't hold up the others.

- Money is stored in whole cents or centavos, never decimals.
- Refunds need their own permission and a fresh MFA check, and can't exceed what was paid. When the provider gave no clear answer for almost a day, a refund is not sent again: an email asks a person to look first. A refund that the bank sends back later counts as failed again.
- A payment that can't be finished within an hour after its end, and refunds that take longer than 3 days, are reported by email.
- Payments work with any record: the project gives the price and is told when it is paid. The sample module shows this with a simple order. Orders are paid in full.

**Notes for when you choose a provider**

- **PayMongo** takes cards, GCash and QR Ph, and accepts an `Idempotency-Key`. It gives live keys only to registered businesses. It stops after 12 webhook retries and doesn't replay missed events. Two of its pages describe the webhook signature differently, so test that first.
- **Stripe's** availability page doesn't list the Philippines.

## 12. Scheduled jobs

Jobs run in a separate worker process. Redis makes sure each run is scheduled once, even with several servers or PM2 processes. A job interrupted by a crash runs again, so every job is safe to repeat. One that stops the whole worker five times is not tried any more. Every run is recorded, and failures send an alert.

| Job | When |
|---|---|
| Delete replaced and removed files | Right after each save, with retries |
| Handle stored payment events that were missed | Every minute |
| Check open payments, pending refunds, and for a week also closed payments | Every 10 minutes |
| Close payments that were never completed | 30 minutes after they start |
| Look for patterns in the history: many failed logins, refused access, new admins. A reused token, an attack on one account, a virus and bad webhook signatures raise their alert at once | Every 5 minutes |
| Audit digest | Hourly |
| Back up the database | Nightly, and before each release |
| Remove expired sessions and codes, old audit entries, old slides, deleted tables past their time, and files nothing points to | Nightly |
| Warn if the last backup is too old, and remind of payments and refunds that need a person | Every morning |
| Load a backup next to the database and compare every table, when the disk has room for it | Monthly |

Emails and notifications are saved in the same transaction as the change that caused them, then sent by the worker. A crash can't lose one or send one for a change that failed.

## 13. Realtime

- Sockets use the same login as the API. The token and origin are checked on connect, and the socket is closed when the session ends or its access token expires. The app then connects again with a new one.
- The server decides which rooms a user joins. A client can't ask for someone else's room.
- Every event is validated and rate limited.
- Connections use WebSocket only and share messages through Redis, so several processes work without special routing.

## 14. Doc Render API

**How the template uses it** (optional module)

- Upload a PDF, PPT or PPTX. A background job sends it for conversion, stores the conversion ID, and tells the user over the socket when it's ready.
- Opening it returns fresh links. Links are cached for up to 5 hours, since they last 6, so many viewers don't use up the 60 requests a minute.
- If the conversion has expired, it is converted again automatically. If the file is replaced, the old conversion ID is cleared.
- A webhook only makes the worker look sooner. Its signature is checked against the raw body, nothing in it is stored, and the status is read again from the API.

**What the module relies on from your guide**

- `POST /v1/convert` with `{ file, callbackUrl? }` and the `x-api-key` header. It answers within about 25 seconds: `200` ready, or `202` still converting.
- `GET /v1/conversions/:id` returns ready, processing, or failed (still HTTP `200`). `404` with `NOT_FOUND_OR_EXPIRED` means convert again.
- Webhook header `x-signature: sha256=<hex HMAC of the raw body>`. Answer within 10 seconds. It retries after 5 seconds, 30 seconds and 2 minutes.
- Limits: 50 MB, 300 pages, 60 requests a minute per key (`429` with `Retry-After`). A failed file is remembered for 10 minutes.

**What I found in the guide**

| # | Problem | Effect | Fix |
|---|---|---|---|
| 1 | `slidesFor()` only waits after a new conversion, not when a stored one is still running | Tested: it returns no slides and the page crashes | Move the wait outside the `if` (below) |
| 2 | The webhook sample fails on a missing body or a malformed signature | Tested on Express 4 and 5: answers `500` instead of refusing | Check both first (below) |
| 3 | Polling every 3 seconds uses 20 requests a minute per waiting page | Three waiting pages use the whole key's limit, and `429` isn't handled | Wait in a background job and respect `Retry-After` |
| 4 | Calls have no timeout | A stuck server holds your requests open | Add a 35-second timeout |
| 5 | Results are cached by URL | Links to private storage change every time, so the same file can be converted again | Convert once per file version and store the ID |
| 6 | No delete endpoint is listed | A deleted confidential file stays there until 24 hours without use (ISO 8.10) | Add `DELETE /v1/conversions/:id` to that service |
| 7 | Webhooks have no timestamp or event ID | An old one can be sent again | Treat it as a hint and re-read the status |
| 8 | A user agent containing "bot" is refused | A project named `robotics-api` could be blocked | Use a fixed user agent |

I couldn't compare the guide with the live server, because it didn't answer from this PC. It may be down or limited to certain networks.

Corrected code for 1 and 2, tested on Express 4 and 5:

```js
export async function slidesFor(record) {
  let data = record.renderId ? await getConversion(record.renderId) : null;
  if (!data) {
    data = await convert(record.sourceUrl);
    record.renderId = data.id; // persist
  }
  if (data.status === "processing") data = await waitUntilReady(data.id);
  if (data.status === "failed") throw new DocRenderError(400, data.error);
  return data;
}
```

```js
app.post("/hooks/doc-render", express.raw({ type: "*/*", limit: "256kb" }), (req, res) => {
  if (!Buffer.isBuffer(req.body)) return res.sendStatus(400);
  const expected = crypto.createHmac("sha256", process.env.DOC_RENDER_WEBHOOK_SECRET).update(req.body).digest();
  const match = /^sha256=([0-9a-f]{64})$/.exec(req.get("x-signature") ?? "");
  if (!match || !crypto.timingSafeEqual(Buffer.from(match[1], "hex"), expected)) return res.sendStatus(401);

  const payload = JSON.parse(req.body.toString("utf8"));
  res.sendStatus(204); // respond fast; do heavy work async
});
```

## 15. ISO/IEC 27001:2022

**What this can and can't do.** ISO 27001 certifies your organisation, not your code. The template covers the technical controls and produces evidence for them. You still need the risk assessment, Statement of Applicability, policies, training, supplier reviews and internal audits.

Control numbers match the ones that the team already uses.

| Annex A control | In the template | Evidence |
|---|---|---|
| 5.15 to 5.18 Access control, identities, authentication information, access rights | Deny by default, roles, ownership checks, one account per person | Access review export |
| 5.21 Supply chain, 8.8 Technical vulnerabilities | Package rules in section 8 | CI reports, parts list (SBOM) per release |
| 5.24 Incident planning, 5.28 Collection of evidence | Runbooks for a leaked key, stolen account and failed webhooks | Runbooks, audit export |
| 5.33 Protection of records | Separate audit schema, signed digest, retention | Digest check report |
| 5.34 Privacy and personal data | Personal fields marked in code, masked in logs, export and erase per user. Audit entries stay, with personal data already masked | Data inventory generated from the code |
| 8.2 Privileged access, 8.3 Access restriction, 8.5 Secure authentication | Section 7 | Test results by control, access review |
| 8.7 Malware | File type checks, image re-encoding, optional ClamAV | Scan result per file |
| 8.9 Configuration, 8.31 Separate environments | Startup checks. Dev, staging and prod each have their own server settings, database and keys | Startup log, deploy history |
| 8.10 Information deletion | File edit rule, retention jobs, user erase | Audit entries, job history |
| 8.11 Masking, 8.12 Leakage prevention | Hidden fields in logs and audit, listed response fields, secret scan | Test results |
| 8.13 Backup | Encrypted every night and before each release. Once a month one is loaded and compared | Job history |
| 8.15 Logging, 8.16 Monitoring, 8.17 Clock sync | Sections 9 and 12, UTC times, clock check | Logs, alert history |
| 8.24 Cryptography | Key rotation, TLS to MySQL and Redis in production, AES-256-GCM for marked fields | Key register |
| 8.25 to 8.29 Secure development, coding and testing | ASVS checklist, lint rules, security tests | CI results |
| 8.32 Change management, 8.33 Test information | Pull request template, required checks, fake seed data only | Pull request history |

`npm run iso:evidence` collects the test results by control, parts list, vulnerability report, access review, personal data inventory, audit trail check, job history and security settings into one folder for an auditor. The full list is in `docs/iso27001/control-map.md`.

## 16. Testing, CI and deployment

- **Tests** use real MySQL and Redis in Docker. Docker Desktop is installed on this PC but must be running.
- **CI (GitHub Actions):** lint, type check, tests on Node 24 and 26, database check (code matches the SQL files), API break check, `npm audit`, secret scan, CodeQL and SBOM.

**Every release goes dev, then staging, then prod.** The code is built once, and that same build moves through all three.

| Step | Starts when | What runs |
|---|---|---|
| Checks | A pull request is opened | All CI checks. Nothing is deployed |
| **dev** | The pull request is merged to `main` | Database changes, new version, health check |
| **staging** | dev is healthy | Backup, database changes, new version, health check |
| **prod** | Someone pushes a `prod-` tag, as the team already does | Refused unless that exact build passed staging. Then backup, database changes, new version, health check |

- If the health check fails, the server goes back to the previous version by itself and the pipeline stops there. It also does that when GitHub loses the connection halfway.
- A release that deletes a table or column stops before prod and names it. Someone must start the deploy by hand and type that name.
- Each environment has its own server settings, database, keys and secrets. Nothing is shared between them.
- Results are posted to Discord if a webhook is set, as you do now.
- **Deployment:** PM2 over SSH, as the team does now. A Dockerfile is included too. The server's identity is checked before anything is copied, and no third-party deploy actions are used.
- An environment can have several servers. Each one is an extra entry in the deploy file.

## 17. Not included

- A real payment provider (decision 2), part payments, subscriptions, payouts, invoices and official receipts
- Multi-tenant data (decision 4) and database triggers for the audit trail
- Admin website or any front end
- Google or Facebook login, and passkeys
- SMS. Email is included, push notifications are in section 19, and others can be added behind the same interface

## 18. Build order

Each stage ends with passing tests, so you can check it before the next one starts.

| Stage | You can check |
|---|---|
| 1. Foundation: settings, logging, errors, `/api/v1`, API docs, `db:sync`, and CI/CD for dev, staging and prod | The app starts, and `db:sync` adds a table and asks before deleting one |
| 2. Audit trail | Every change leaves an entry |
| 3. Worker, cron jobs and email | A job runs once with two processes |
| 4. Login, roles and permissions | Web and mobile login, MFA, logout everywhere |
| 5. Files and the sample module | Edit an image and see one file left in storage |
| 6. Realtime | Two users receive only their own events |
| 7. Payments and idempotency | Pay a sample order with the fake provider, then try to pay it twice |
| 8. Doc Render | Upload a PPTX and get slides |
| 9. ISO evidence, runbooks, backup and a security review | The evidence folder |
| 10. Additions for the mobile app (section 19). Its retry key belongs to stage 4 | A push arrives on a phone, and stops after signing out |

**What I need from you:** Docker Desktop running from stage 1. For stage 8, a Doc Render API key, its webhook secret and a network that can reach the server. Until then that module is built against a fake server that follows your guide. For stage 10, an access token from a free Expo account.

**It is done when these tests pass:**

- Replacing an image leaves exactly one stored file, even when the save fails halfway or two edits happen at once.
- The same payment request sent 20 times at once creates one payment.
- The same payment webhook sent 20 times at once marks the order paid once.
- Starting a second checkout for one order returns the first one, and a late extra payment is flagged for refund.
- A payment event survives a crash between being stored and being handled.
- Using an old refresh token ends that session.
- No endpoint returns another user's record when its ID is changed.
- `db:sync` adds a new table and column by itself, keeps data when a column is resized or renamed, and deletes nothing without the typed name.
- A write that leaves no audit entry fails the test run.
- A breaking change to `v1` fails CI.
- A deploy with a failing health check returns to the previous version, and a build that skipped staging can't reach prod.
- `npm audit` shows no high or critical issue.
- A fresh copy runs on Windows and Linux with `npm ci`, `npm run setup` and `npm run dev`.

## 19. Additions for the mobile app

Added on 2026-12-16, when the plan of the Expo app template (`expo-react-native-template`, section 9 of its plan) was approved. They bring push notifications, an inbox, email links that open the app, and fewer unwanted sign-outs on mobile data.

**Build the retry key together with stage 4,** because it is part of the sign-in. Everything else is stage 10 and only adds to what is there.

**Retry key for token refresh**

A phone can lose the answer to a refresh for longer than 10 seconds. Today it then comes back with the old token, and the person is signed out for no reason.

- The app makes a random key (32 bytes, base64url, so 43 characters), saves it, and sends it as `retryKey` with `POST /auth/refresh`. The field is optional, so nothing changes for browsers and other apps.
- When the server replaces the token, it stores the SHA-256 hash of that key with the session. That is one extra column, `retryKeyHash`, empty by default and marked as secret.
- The previous token with the same key gets the same refresh token again, however much later. Without the key, or with another one, the 10 seconds stay as they are, and after them the session ends.
- This only holds for the token right before the current one. An older one always ends the session.

**Endpoints.** They are under `/me`, like the other things that belong to the person who is signed in.

| Endpoint | For |
|---|---|
| `PUT /me/devices/:deviceId` | Registers this phone: push token, `android` or `ios`, app version, language. The app makes the ID. The registration belongs to the session, so signing out, a ban or "sign out other devices" also stops the pushes |
| `DELETE /me/devices/:deviceId` | Stops pushes to this phone |
| `GET /me/notifications` | The inbox, newest first, with the normal paging |
| `GET /me/notifications/unread-count` | The number on the app's icon |
| `POST /me/notifications/:id/read`, `POST /me/notifications/read-all` | Marks as read |
| `GET` and `PUT /me/notification-preferences` | `orders` and `general`, on or off. Security messages can't be switched off |

**Sending a push**

- `NotificationsService` gets a method next to `email()`. It saves the inbox entry and the job in the same transaction as the change, so a push can't get lost or be sent for a change that failed.
- Each kind of message has two texts, in English and Filipino: the full one for the inbox, and a short one for the push **without names, amounts or other personal data**, because it passes through Expo and Google or Apple and shows on a locked phone.
- The push also carries the notification's ID, the user's ID, and where a tap leads (`screen` and `id`), never a web address.
- The worker sends through Expo in groups of up to 100, and asks 15 minutes later whether each one was delivered. A phone that removed the app is forgotten.
- New settings: `PUSH_PROVIDER` (`none`, the default, or `expo`) and `EXPO_ACCESS_TOKEN`. With `none`, the inbox still works. `exp.host` joins the list of hosts the server may call.
- Inbox entries are deleted after 90 days. Erasing a user also deletes their phones and inbox.
- With realtime on, the server sends `inbox.changed` and `order.changed` with an ID and nothing else. The app then asks the API.

**Email links that open the app**

- `/.well-known/assetlinks.json` (Android) and `/.well-known/apple-app-site-association` (Apple), made from two new settings: the app's IDs and signing certificates. Without those settings they answer `404`.
- Simple pages without forms or scripts at `/sign-up`, `/invitation` and `/reset-password`, for projects where `WEB_URL` is the API's own address. They say "open this link on your phone" and show the store links. The secret part after `#` stays in the browser.
- A page at `/delete-account` that says how to delete an account in the app, how to ask for it by email without the app, and what is kept and for how long. Google requires such a page. Deleting the account itself already works (`POST /me/erase`).

**It is done when these tests pass:**

- The previous refresh token with the right retry key gets the same token an hour later. With a wrong key or none, the session ends.
- A phone gets no push after signing out, after its session was ended from another device, and after the user was disabled.
- A phone that a new password or a change to two-step sign-in signs out still gets the push about that change, once, and nothing after it. (Decided by the user on 2026-12-17.)
- A push is sent once with two worker processes, and not at all when the change is rolled back.
- No push text contains the user's name, email address or an amount.
- Another person's phone or inbox entry answers `404`.

**Built on 2026-12-17: what the app needs to know beyond the text above.** Everything is in `openapi/v1.json` under the tag `Notifications`.

| What | How it works |
|---|---|
| Language of the inbox | `GET /me/notifications?language=en` or `fil`. Without it, English. The server keeps both texts, so a person can change the language later |
| An entry | `{ id, category, title, text, target: { screen, id }, readAt, createdAt }`. `id` in `target` is `null` for screens that need none. The server uses the screens `order` (with an ID), `devices` and `inbox` |
| Unread number | `{ count }` |
| `read-all` | Optional `upTo`: the newest entry that the app shows. Whatever arrived after it stays unread |
| `PUT /me/devices/:deviceId` | `{ pushToken, platform: 'android' \| 'ios', appVersion, language: 'en' \| 'fil' }`. The ID is a UUID. Send it after each sign-in, when a value changes, **and at every start of the app** while somebody is signed in, which does no harm. When another person signs in on the same phone, they take the registration over |
| Preferences | `{ orders, general }`. What a `PUT` leaves out stays as it is. Switched off means no push, while the inbox still gets the message |
| `data` of a push | `{ notificationId, userId, screen, id }` |
| Channels on Android | `orders`, `security` and `general`. **The app must create them before it registers the phone**, because Android hides a push for a channel that doesn't exist |
| A push that arrives twice | `tag` and `collapseId` are the entry's ID, so the phone shows it once. `badge` is the unread number, for iPhones |
| Read before it was sent | No push. So somebody who has the inbox open doesn't also hear the phone |
| A phone that is off | Gets a push for 3 days (`ttl`). After that the message is only in the inbox |
| A new password, or a change to two-step sign-in that signs out devices | A password change, a new password with the link in an email, turning two-step sign-in on, and an admin turning it off. The phones that this signs out still get the push about it, once, and nothing after it. So the person hears about it even when a thief made the change. The app is signed out then, so a tap only opens it (see `data.userId`) |
| `inbox.changed` | `{ id }`, for a new entry and after reading. After `read-all` it is the newest entry that became read |
| Messages | Security: new sign-in, password changed, two-step sign-in changed, wrong codes, wrong passwords. They also come by email. Orders, from the sample: received, paid, refunded |
| Paying without a website | `/payments/<id>` is also a page of the API when `WEB_URL` is its own address. It says to go back to the app |
| Settings | Also `ANDROID_APPS`, `APPLE_APPS`, `STORE_LINKS` and `SUPPORT_EMAIL`. The last one makes the page `/delete-account` |

How to set it up is in `docs/mobile-app.md`.

## 20. Sources

- Security: [OWASP Top 10:2025](https://owasp.org/Top10/2025/0x00_2025-Introduction/), [OWASP CSRF cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html), [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)
- Payments: [Idempotency-Key header, IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/), [PCI SAQ A change](https://blog.pcisecuritystandards.org/faq-clarifies-new-saq-a-eligibility-criteria-for-e-commerce-merchants), [PayMongo go-live checklist](https://docs.paymongo.com/docs/developer-tools-go-live-checklist), [PayMongo retry rules](https://docs.paymongo.com/docs/developer-tools-retry-logic), [Stripe availability](https://stripe.com/global)
- Versioning: [RFC 9745 Deprecation](https://www.rfc-editor.org/rfc/rfc9745), [RFC 8594 Sunset](https://www.rfc-editor.org/rfc/rfc8594)
- Platform: [Node.js release schedule](https://github.com/nodejs/Release), [MySQL support dates](https://endoflife.date/mysql), [Prisma 8 databases](https://www.prisma.io/docs/orm/supported-databases), [TypeORM 1.0](https://typeorm.io/blog/typeorm-1-0), [MinIO archived](https://github.com/minio/minio), [Socket.IO with several processes](https://socket.io/docs/v4/using-multiple-nodes/)
- Push: [Expo push service](https://docs.expo.dev/push-notifications/sending-notifications), [Google on account deletion](https://support.google.com/googleplay/android-developer/answer/13327111)
- ISO: [Annex A overview](https://isms.online/iso-27001/annex-a)
