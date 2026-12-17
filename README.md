# Backend template

A finished backend that any project can start from, made with Node.js, Express, TypeScript and MySQL. Login, roles, an audit trail, payments, files, scheduled jobs, live updates and push notifications are built in and tested. You add the tables and rules of your own business.

It works for web front ends, for mobile apps, and for both at once.

## Contents

| Use it | Look something up | Run it |
|---|---|---|
| [What you get](#what-you-get) | [Specifications](#specifications) | [Tests](#tests) |
| [Quick start](#quick-start) | [How it works](#how-it-works) | [Releases and servers](#releases-and-servers) |
| [Start your own project](#start-your-own-project) | [Folders](#folders) | [Before the first release](#before-the-first-release) |
| [Add a feature](#add-a-feature) | [Settings](#settings) | [ISO 27001](#iso-27001) |
| [Change the database](#change-the-database) | [Commands](#commands) | [When something is wrong](#when-something-is-wrong) |
| [Use the API](#use-the-api) | [Endpoints](#endpoints) | [All guides](#all-guides) |
| [What each part does](#what-each-part-does) | [Security](#security) | |

## What you get

| Part | What it does |
|---|---|
| **Login** | Email and password, two-step sign-in with an authenticator app, invitations, password reset, and a list of signed-in devices |
| **Access** | Every endpoint says who may use it. Roles with permissions, which you can change while it runs |
| **Audit trail** | Records every create, update and delete by itself, with secrets hidden. Signatures show if somebody changed it |
| **Payments** | Every rule that must not go wrong with money. You choose the provider, and add one class and its settings |
| **Files** | Images and documents. A new file replaces the old one, so nothing is left behind |
| **Slides** | Shows PDF and PowerPoint files as images, with the Doc Render API |
| **Jobs and email** | Scheduled jobs, and work that survives a crash and runs again when it fails |
| **Live updates** | Sockets that tell open apps what changed |
| **Mobile app** | Push notifications, an inbox, and links in emails that open the app |
| **Database sync** | One command compares your code with the database and adds what is new. It always asks before it deletes |
| **API versions** | `/api/v1` keeps working for old apps while you build `v2` |
| **Releases** | Dev, then staging, then prod, with a way back |
| **Backups** | Encrypted every night, and tested every month by loading one |
| **ISO 27001** | Controls, tests and evidence for the technical part |

**Not included:** a real payment provider, an admin website, sign-in with Google or Facebook, passkeys, text messages, and several client companies in one database.

## Quick start

You need [Node.js](https://nodejs.org) 24.16 or newer, and [Docker Desktop](https://www.docker.com/products/docker-desktop/), which must be running.

```bash
npm ci
npm run setup   # makes .env, starts MySQL, Redis and a test mailbox, creates the tables and an admin
npm run dev     # starts the API and the worker, and restarts them when you change a file
```

`setup` prints the admin's password once. If a port is taken, it uses the next free one and prints the right addresses.

| Address | What is there |
|---|---|
| `http://localhost:4000/docs/v1` | Every endpoint, ready to try. In production it is off, unless you set `API_DOCS=on` |
| `http://localhost:8025` | The test mailbox. No email leaves your PC |
| `http://localhost:4000/health/ready` | Whether MySQL, Redis and the worker are up |

Sign in with `POST /auth/login` and `"client": "mobile"`, click **Authorize**, and paste the `accessToken`. An admin must first [set up two-step sign-in](docs/getting-started.md#look-around).

## Start your own project

1. Copy the folder, but without `.git`, `node_modules`, `.env`, `secrets` and `storage` at the top. (`src/platform/storage` is code, so you need that one.) On GitHub, **Use this template** does this for you.
2. Name the folder and the `name` in `package.json` after your project, for example `my-shop`. Don't change that name later, because the database, files and backups belong to it.
3. Run `npm ci`, `npm run setup` and `npm run dev`.
4. Make the [decisions](docs/getting-started.md#settings-to-decide-before-the-first-release), such as who may sign up.
5. Look at the samples (products, orders and documents). Then delete them with `npm run remove:sample`, at the latest before the first release.
6. Replace this README with one about your project, and keep the guides in `docs/`. Some of their examples point to the samples, so look at those in the template.

Your project is a copy. Later improvements of the template don't reach it by themselves.

## Specifications

### What it is made with

| Part | Used here |
|---|---|
| Runtime | Node.js, at least 24.16. Tested on 24 and 26 |
| Language | TypeScript 6 with strict checks, ES modules |
| Web | Express 5, and Zod 4 to check everything that comes in |
| Database | MySQL 8.4, with TypeORM 1.1 |
| Queue, limits and live updates | Redis or Valkey, BullMQ 6, Socket.IO 4 |
| Login | Passport JWT, RS256 with 3072-bit keys, argon2id |
| Files | A disk, or Amazon S3 and compatible services. sharp for images, ClamAV if you want a virus check |
| Outside services, all optional | Your payment provider, Expo for pushes, Doc Render for slides. Email needs any SMTP server |
| Description of the API | OpenAPI 3.1, in `openapi/v1.json` |
| Tests | Vitest 5, with a real MySQL, Redis and S3 server in Docker |
| Pipeline | GitHub Actions |
| Server | Linux with PM2 and nginx, or Docker |

### Limits

| What | Limit |
|---|---|
| Signed in | 30 days from the sign-in (`SESSION_DAYS`), also when somebody uses the app every day. Until the next sign-in, that phone then gets no pushes either. On up to 50 devices. An access token works for 10 minutes |
| Password | 15 to 128 characters (`PASSWORD_MIN_LENGTH`), and not known from a leak |
| Wrong passwords | 5 in 15 minutes for one account from one internet address, and 100 an hour for one account from everywhere |
| Wrong codes | 5 in 15 minutes, 20 a day and 60 a week |
| Links in emails | 24 hours to sign up, 7 days for an invitation, 30 minutes for a new password. Each works once |
| Requests | 300 a minute for a person, and 1,200 for an internet address |
| A request without a file | 100 KB |
| Files | Images up to 10 MB, and PDF, PPT and PPTX up to 50 MB. 2 GB a day for a person |
| Links to files | 10 to 15 minutes |
| Lists | 20 entries a page, up to 100 |
| A job that fails | 10 tries in about 7 hours, and 3 tries for a scheduled job. Then you get an email |

### How long things are kept

| What | How long |
|---|---|
| Audit trail | 365 days (`AUDIT_RETENTION_DAYS`) |
| Deleted tables and columns | 30 days (`TRASH_RETENTION_DAYS`) |
| Backups | 14 days (`BACKUP_KEEP_DAYS`) |
| Messages in the inbox, failed jobs, and the list of scheduled jobs that ran | 90 days |
| Sessions that ended | 7 days |
| Payments | For ever, until you [decide how long you must keep them](docs/payments.md#how-long-payments-are-kept) |

### Standards

- **OWASP ASVS 5.0** for the [security checklist](docs/iso27001/security-checklist.md), and the OWASP cheat sheets for storing passwords and for CSRF
- **NIST SP 800-63B-4** for passwords
- **ISO/IEC 27001:2022** for the [numbers in test names and evidence](docs/iso27001/control-map.md)
- **PCI DSS:** customers pay on the provider's page, so card numbers never reach your server
- **RFC 9745 and RFC 8594** for telling apps that an API version ends, and the IETF draft for the `Idempotency-Key` header

## How it works

```
 web and mobile apps
         |  https
       nginx
         |
    API, 2 processes ------> MySQL    your data, the audit trail, waiting jobs
         |                     ^
         v                     |
       Redis --------------> worker ---> email, pushes, payment provider, slides,
 limits, queue, sockets                  backups, cleaning up
```

What happens to a request that changes something:

1. The API counts it for the limits, and checks who is asking and whether they may do this.
2. It checks every field. An unknown field is refused.
3. The service saves everything in one transaction: the change, its entry in the audit trail, and the jobs that follow from it, such as an email. Either all of it is saved, or nothing.
4. The answer contains only the fields that the route lists. A new column stays private until you add it there.
5. The worker does the jobs. When one fails, it tries again.

## Folders

```
src/
  api/v1/        the routes: who may call what, what goes in, and what comes out
  modules/       the rules of each part, and everything that touches its tables
    auth  users  roles  audit  files  notifications  payments  slides
    products  orders  documents      samples, to look at and then delete
  jobs/          what the worker does, and when
  platform/      tools for all parts: settings, database, http, jobs, sockets, storage, security
  app/           puts the parts together
  cli/           the commands
migrations/      the SQL files that change the database, made by db:sync
openapi/         the description of the API, made by npm run openapi
tests/           unit tests (fast), and integration tests with real servers
scripts/         makes new modules, removes the samples
deploy/          what runs on a server during a release
.github/         checks for pull requests, and releases
docs/            the guides
```

`platform` knows nothing about your business, and `modules` know nothing about API versions.

## Settings

They are in `.env`, which `npm run setup` makes. **`.env.example` explains every one.** The app checks them when it starts, and lists everything that is wrong. A server also refuses development passwords, and connections to other servers without encryption.

| Group | What you decide | Settings |
|---|---|---|
| App | Its name, its addresses, and which websites may use it | `APP_NAME`, `APP_TITLE`, `APP_ENV`, `PUBLIC_URL`, `WEB_ORIGINS`, `WEB_URL`, `APP_TIMEZONE` |
| Server | Where it listens, what it logs, and which parts are on | `HOST`, `PORT`, `TRUST_PROXY`, `LOG_LEVEL`, `API_DOCS`, `REALTIME` |
| Accounts | Who may sign up, and who needs two-step sign-in | `SIGNUP_MODE`, `MFA_REQUIRED`, `PASSWORD_MIN_LENGTH`, `PASSWORD_LEAK_CHECK`, `SESSION_DAYS` |
| MySQL and Redis | Where they are. Three logins, so the app itself can't change tables | `DB_...`, `REDIS_URL` |
| Email | Your mail server, and who gets alerts | `SMTP_...`, `MAIL_FROM`, `ALERT_EMAIL` |
| Secrets | The keys for logins, file links, encrypted columns and backups | `APP_SECRET`, `DATA_ENCRYPTION_KEYS`, `JWT_KEYS_DIR` |
| Files | On this server's disk or in S3, and a virus check | `STORAGE_DRIVER`, `STORAGE_DIR`, `S3_...`, `CLAMAV_URL` |
| Payments | Which providers. Empty turns payments off | `PAYMENT_PROVIDERS` |
| Slides | Empty turns them off | `DOC_RENDER_...` |
| Mobile app | Pushes, links that open the app, and the page about deleting an account | `PUSH_PROVIDER`, `EXPO_ACCESS_TOKEN`, `ANDROID_APPS`, `APPLE_APPS`, `STORE_LINKS`, `SUPPORT_EMAIL` |
| Keeping | For how many days, and where backups go | `AUDIT_RETENTION_DAYS`, `TRASH_RETENTION_DAYS`, `BACKUP_KEEP_DAYS`, `BACKUP_DIR` |

A secret can also come from a file, for example with `DB_PASSWORD_FILE=/run/secrets/db`. Never commit `.env`.

## Commands

| Command | What it does |
|---|---|
| `npm run setup` | Prepares your PC. You can run it again at any time, and it keeps what is there |
| `npm run dev` | Starts the API and the worker |
| `npm run check` | Runs every check and test. Do this before you push |
| `npm run format` | Corrects the layout of all files, when `check` complains about it |
| `npm run new:module purchase-orders` | Makes a table, an API, permissions and tests for a new feature |
| `npm run db:sync` | Makes your database match the code, and writes the SQL file for the servers |
| `npm run db:migrate` | Runs the SQL files that your database doesn't have yet, for example after `git pull` |
| `npm run db:create` | Creates an empty database and its logins. On your PC, `setup` does that for you |
| `npm run openapi` | Updates the description of the API |
| `npm run admin -- --email you@company.com --name "Your Name"` | Makes an admin, or lets one back in |
| `npm run jobs` | Lists failed jobs, and runs jobs again |
| `npm run db:backup`, `npm run db:restore` | Saves the database, and tests or brings back a copy |
| `npm run keys:rotate` | Replaces the key that signs logins |
| `npm run audit:verify` | Checks that nobody changed the audit trail |
| `npm run access:review` | Lists who may do what |
| `npm run iso:evidence` | Collects evidence for an auditor |
| `npm run remove:sample` | Deletes the sample products, orders and documents |

Options come after `--`. Most commands list theirs with `--help`, for example `npm run jobs -- --help`. On a server, run the built file in the folder of the running version instead: `cd /srv/shop/current && node dist/cli/jobs.js --help`.

## Add a feature

```bash
npm run new:module purchase-orders              # a plural, in small letters with dashes
npm run new:module purchase-orders -- --image   # every record also gets an image
```

1. Add your columns to the entity in `src/modules/purchase-orders/`, and the same fields to `src/api/v1/purchase-orders.routes.ts`.
2. `npm run db:sync` makes the table, and writes its SQL file.
3. `npm run openapi`, then `npm run check`.
4. Commit everything, including the new file in `migrations/`.

The new table is in the audit trail by itself. Admins can use the new endpoints right away, and other roles need `purchase-orders.read` or `purchase-orders.write`.

[Adding a feature](docs/adding-a-feature.md) shows the rest: images, jobs, messages to people, live updates, payments and a second API version.

## Change the database

Change the entity, then run `npm run db:sync`. It compares your code with your database.

| What changed in your code | What it does |
|---|---|
| A new table or column | Adds it without a question |
| A column that may have a new name | Asks whether you renamed it, and then keeps its data |
| A table or column is gone | **Asks first. You must type its name.** The data can be brought back for 30 days |
| Another type, or a required column without a default | Asks first, and says what happens to the rows that are there |
| Rows that don't fit the new type | Refuses, and says how many there are |

Servers never compare anything. They only run the SQL files that you committed and somebody reviewed. Production asks again before it deletes: the release stops until you enter the exact names.

## Use the API

Everything is under `/api/v1`. The full guide for web and mobile developers is [using the API](docs/using-the-api.md).

```jsonc
// It worked
{ "success": true, "message": "OK", "data": { "id": "..." }, "meta": { "nextCursor": "..." } }
// It didn't
{ "success": false, "message": "Some fields are not valid", "code": "VALIDATION_FAILED", "error": {},
  "errors": [{ "field": "price", "message": "..." }], "requestId": "..." }
```

- **Errors:** in your code look only at `code`. `message` is for people, and can change.
- **Login on the web:** the server sets cookies that scripts can't read. Send the `csrfToken` from the answer as `X-CSRF-Token` with everything except `GET`.
- **Login in a mobile app:** send `"client": "mobile"`, keep the `refreshToken` in the phone's secure storage, and send the `accessToken` as `Authorization: Bearer ...`.
- **Lists:** send `meta.nextCursor` as `?cursor=` to get the next page.
- **Orders, payments and refunds** need an `Idempotency-Key`, so that a request that is sent twice happens once.
- **Money** is a whole number in the smallest unit: ₱199.50 is `19950` and `PHP`.
- **Files:** a form with the fields as JSON in `data`, and the file in a part of its own.
- **Live updates:** a socket sends only what changed and its ID. Your app then asks the API.
- **Versions:** within `v1`, fields and endpoints are only added. Every pull request is checked for that.

## Endpoints

`/docs/v1` shows each one with its fields. Below, "code" means that the person must have entered a code from their authenticator app in the last 5 minutes.

| Part | Endpoints | Who may use them |
|---|---|---|
| Sign-in | `POST /auth/login`, `/auth/login/code`, `/auth/refresh`, `/auth/logout`, `/auth/sign-up`, `/auth/sign-up/complete`, `/auth/invitation/accept`, `/auth/forgot-password`, `/auth/reset-password` | Everyone |
| My account | `GET` `PATCH /me`, `POST /me/password`, `/me/data`, `/me/erase` | Everyone who is signed in |
| My devices | `GET` `DELETE /me/sessions`, `DELETE /me/sessions/:id` | Everyone who is signed in |
| My two-step sign-in | `POST /me/mfa/setup`, `/me/mfa/confirm`, `/me/mfa/check`, `/me/mfa/recovery-codes`, `/me/mfa/disable` | Everyone who is signed in |
| My messages | `GET /me/notifications`, `GET /me/notifications/unread-count`, `POST /me/notifications/:id/read`, `POST /me/notifications/read-all` | Everyone who is signed in |
| My pushes | `PUT` `DELETE /me/devices/:deviceId`, `GET` `PUT /me/notification-preferences` | Everyone who is signed in |
| Users | `GET /users`, `GET /users/:id` | `users.read` |
| | `POST /users`, `PATCH /users/:id`, `POST /users/:id/invitation`, `DELETE /users/:id/sessions` | `users.write` |
| | `DELETE /users/:id`, `DELETE /users/:id/mfa` | `users.write` and a code |
| | `GET /users/:id/data` | `users.export` and a code |
| | `PUT /users/:id/roles` | `roles.write` and a code |
| Roles | `GET /roles`, `GET /permissions` | `roles.read` |
| | `POST /roles`, `PATCH` `DELETE /roles/:id` | `roles.write` and a code |
| Audit trail | `GET /audit-logs` | `audit.read` |
| | `GET /audit-logs/export` | `audit.export` and a code |
| Payments | `GET /payment-providers`, `GET /payments/:id`, `POST /payments/:id/check` | Everyone who is signed in, for their own payments |
| | `GET /payments`, `GET /payments/:id/refunds` | `payments.read` |
| | `POST /payments/:id/refunds`, `POST /payments/:id/resolve` | `payments.refund` and a code |
| Samples | `/products`, `/orders`, `/documents` | Deleted by `remove:sample` |

Outside `/api` are `/docs/v1`, `/health/live`, `/health/ready`, `/webhooks/...`, `/files/...`, `/.well-known/jwks.json`, `/socket.io` for live updates, the [pages for a mobile app](docs/mobile-app.md#links-in-emails), and `/fake-payments/...` while you use the test payments.

## What each part does

**Audit trail.** Every create, update and delete is recorded with who, when, from where, and the old and new values. It is saved together with the change, so there is never one without the other. Passwords and keys are hidden, and names and email addresses are masked. The history lives in a database of its own, where the app can add and read but not change. Every hour it is signed, and `npm run audit:verify` finds any change. Admins search it with `GET /audit-logs`.

**Payments.** Until you add a real provider, you pay on a test page. The price always comes from your database. An order only becomes paid when the provider itself confirms it, never because an app, a page or a webhook says so. Paying twice, lost answers, late money and refunds are taken care of. See [payments](docs/payments.md).

**Files.** One call in your service follows a simple rule: a new file replaces the old one, `null` removes it, and leaving it out keeps it. Images are made new from their pixels, so nothing hidden survives. Links to files stop working after 15 minutes. See [images and documents](docs/adding-a-feature.md#images-and-documents) and [slides](docs/slides.md).

**Jobs.** Emails, pushes and calls to other systems are saved as jobs together with the change. So they can't get lost, and nothing is sent for a change that failed. These run by themselves, at the time in `APP_TIMEZONE` (at first `Asia/Manila`):

| When | Job |
|---|---|
| Every minute, every 10 minutes | Follow up on payments, and ask providers about open ones |
| Every 5 minutes | Look for attacks and new admins in the audit trail, and send an alert |
| Every hour | Sign the new entries of the audit trail |
| At 01:30 | Back up the database |
| From 02:15 to 03:10 | Delete what is past its time: history, sessions, messages, deleted columns, files that nobody needs |
| At 09:00 | Check that there is a fresh backup, and remind you of payments that need a person |
| On the first of the month | Load the newest backup and compare it with the database |

**Mobile app.** `notifications.tell()` puts a message in somebody's inbox and shows a push on their phones, in English or Filipino. A push never has a name or an amount in it, because it passes through other companies and shows on a locked phone. Messages about security, such as a new password, also come by email, and reach the phones that the change signed out. So people hear about it even when a thief made the change. Without pushes, the inbox still works. See [the mobile app](docs/mobile-app.md).

## Security

| Somebody tries to | What stops it |
|---|---|
| Guess a password | Long passwords that were not leaked, argon2id, 5 tries in 15 minutes, two-step sign-in |
| Use a stolen login | Access tokens end after 10 minutes, and refresh tokens work once. Using an old one ends the session. People see and end their own sessions |
| Make a browser act for a user (CSRF) | A signed token, `__Host-` cookies, and a list of allowed websites |
| Put a script into a text (XSS) | Answers are JSON, strict security headers, and `richText()` cleans HTML |
| Inject SQL | Values are always passed separately. A lint rule refuses anything else |
| See someone else's records | Services check the owner, and answer "not found" |
| Send extra fields, or find hidden ones | Unknown fields are refused, and only listed fields are sent |
| Upload something dangerous | The type is read from the contents, images are made new, and documents can be checked for viruses |
| Pay twice, or fake a payment | Idempotency keys, locks in the database, and only the provider's own answer counts |
| Change the history | The app's login may not, and signatures show it |
| Get in through a package | Exact versions, a wait of 7 days for new ones, no install scripts, and a check of every pull request |

You get an email about attacks, new admins, failed jobs, missing backups, a full disk, and when MySQL, Redis or the worker is down.

**Your part:** every new service method must check that the record belongs to the person who asks. Add a test with a second person. The [security checklist](docs/iso27001/security-checklist.md) has the rest.

## Tests

```bash
npm run check          # types, lint, format and all tests
npm run test:unit      # only the fast ones, without Docker
npm test -- orders     # only files with "orders" in their name
```

There are more than 800 tests. Most of them use a real MySQL, Redis and S3 server, which they start in Docker and remove afterwards, so your own database isn't touched. `npm run new:module` also makes tests for your feature.

Some tests guard the rules of the project itself. For example, they fail when a column named `token` isn't marked as secret, when a table about people is missing from the copy of personal data, and when a setting isn't explained in `.env.example`.

## Releases and servers

Every release goes **dev, then staging, then prod**. It is built once, and that same build moves through all three.

| You do this | GitHub does this |
|---|---|
| Open a pull request | Runs all checks on Node 24 and 26. Deploys nothing |
| Merge it to `main` | Deploys to **dev**, and when dev is healthy to **staging** |
| Push a tag that starts with `prod-` | Deploys to **prod**, only if that exact build passed staging |

Staging and prod first make a backup. The new version then starts next to the running one, and if it isn't healthy, the release goes back by itself. [Deploying](docs/deploy.md) explains how to set up a server and GitHub, and how to use Docker instead.

## Before the first release

- [ ] The samples are gone (`npm run remove:sample`)
- [ ] You made the [decisions about settings](docs/getting-started.md#settings-to-decide-before-the-first-release)
- [ ] Dev, staging and prod each have [their own server settings, database and secrets](docs/deploy.md#setting-up-a-server)
- [ ] `main` and the `prod-` tags are [protected on GitHub](docs/deploy.md#setting-up-github)
- [ ] `DATA_ENCRYPTION_KEYS` is also kept outside the server. Without it, backups can't be opened
- [ ] [Backups are copied](docs/deploy.md#backups) to another place every day, and you have [brought one back](docs/runbooks/restore-backup.md) once
- [ ] Somebody reads the emails to `ALERT_EMAIL`, and a service outside checks that `/health/ready` says `ok`
- [ ] The server [starts new log files](docs/deploy.md#logs) and deletes old ones
- [ ] Your [payment provider](docs/payments.md#adding-a-provider) is tested on staging, if you have one
- [ ] The [mobile app](docs/mobile-app.md) is set up, if you have one
- [ ] You went through the [security checklist](docs/iso27001/security-checklist.md)

## ISO 27001

ISO 27001 certifies your company, not your code. The template does the technical part, and [this map](docs/iso27001/control-map.md) shows which controls it covers and where the evidence is. `npm run iso:evidence` collects that evidence in one folder: tests by control, settings, who has access, the audit trail, jobs and packages. [What your company must do](docs/iso27001/responsibilities.md) lists the rest.

## When something is wrong

| You see | Do this |
|---|---|
| Docker could not start them | Open Docker Desktop and wait until it is ready |
| A list of settings that are wrong | Correct them in `.env`, and compare it with `.env.example` |
| The database is behind the code | `npm run db:migrate`, or `npm run db:sync` after your own change |
| You forgot the admin's password, or lost the phone | `npm run admin -- --email admin@example.com` prints a link |
| A test says that the API doesn't match its description | `npm run openapi`, then look at what changed |

More for your PC is in [getting started](docs/getting-started.md#when-something-doesnt-work). For a server:

| What happened | Guide |
|---|---|
| You got an alert by email | [Alerts](docs/runbooks/alerts.md) |
| A key or password leaked | [Leaked key](docs/runbooks/leaked-key.md) |
| An account was stolen | [Stolen account](docs/runbooks/stolen-account.md) |
| Webhooks fail | [Failed webhooks](docs/runbooks/failed-webhooks.md) |
| Data is lost, or the server is | [Restoring a backup](docs/runbooks/restore-backup.md) |
| A database change failed | [Database change](docs/runbooks/database-change.md) |
| A package has a known vulnerability | [Vulnerable package](docs/runbooks/vulnerable-package.md) |
| The audit trail was changed | [Audit tampering](docs/runbooks/audit-tampering.md) |
| No push arrives | [The mobile app](docs/mobile-app.md#when-no-push-arrives) |

## All guides

| For | Guide |
|---|---|
| Whoever starts a project | [Getting started](docs/getting-started.md) |
| Backend developers | [Adding a feature](docs/adding-a-feature.md), [payments](docs/payments.md), [slides](docs/slides.md) |
| Web and mobile developers | [Using the API](docs/using-the-api.md), [the mobile app](docs/mobile-app.md) |
| Whoever runs the servers | [Deploying](docs/deploy.md), and the guides in the table above |
| Whoever prepares an audit | [What the template covers](docs/iso27001/control-map.md), [what your company must do](docs/iso27001/responsibilities.md), [security checklist](docs/iso27001/security-checklist.md) |
| Whoever wants to know why | [The design](docs/superpowers/specs/2026-12-16-backend-template-design.md), with every decision and its reason |

## License

None yet. `package.json` is marked `private`, so nobody can publish it by accident. Choose a license before you give the code to others.
