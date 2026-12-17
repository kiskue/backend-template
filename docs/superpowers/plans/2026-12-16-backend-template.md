# Backend Template Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A reusable Express + TypeScript backend with login, permissions, audit trail, files, payments, jobs, realtime, database sync and a dev → staging → prod pipeline, all tested.

**Architecture:** One codebase, two processes (API and worker). Every write goes through TypeORM inside a transaction, where a subscriber records the audit entry. Side effects (email, file deletion, sockets, payments) leave through an outbox table and run in the worker. Schema changes are generated as SQL files by `db:sync` and replayed everywhere else by `db:migrate`.

**Tech Stack:** Node 24/26, Express 5, TypeScript 6, Zod 4, TypeORM 1.1 + mysql2, MySQL 8.4, BullMQ 6 + ioredis on Redis/Valkey, Socket.IO 4, Passport JWT, Vitest 5, Testcontainers.

**Spec:** `docs/superpowers/specs/2026-12-16-backend-template-design.md`

## What turned out different

This plan was written before the code. Where they differ, the code and the guides in `docs/` are right. The main differences:

| Task | What was built |
|---|---|
| All | Tests are in `tests/unit` and `tests/integration`. `createContainer(config, 'api' \| 'worker', replace?)` builds all services, and tests start from `createTestApi()` |
| 1 | `src/platform/db/logins.ts` creates the schemas and logins, locally and on servers. There is no `01-logins.sh` |
| 3 | `/health/ready` answers `503` only when MySQL is down. With only Redis down it answers `200` and `degraded`, because most routes keep working. Rate limits are our own, in `src/platform/security/rate-limiter.ts` |
| 5 | The code is in `src/platform/db/schema/`. `db:migrate -- --plan` and `db:sync -- --check` replace `db-status`. With nobody there to answer, `db:sync` keeps the column and goes on, while `db:migrate` refuses. A change that rounds or cuts values also needs a yes. A database remembers which project and environment it belongs to, and refuses all others |
| 6 | `codeql.yml` replaces `security.yml`, and the secret scan is part of `ci.yml`. `release.sh` tries the new version on a spare port first, and goes back by itself, so there is no `rollback.sh`. It finishes even when GitHub loses the connection. `first-time.sh` prepares a new server |
| 7, 8 | `AuditService.record(entry, tx?)`. Entries have only `seq`, no second ID. Deleting expired entries is signed too, so it can't be used to hide something |
| 9, 10 | `defineJob` and `defineSchedule` live in `src/platform/jobs/define.ts`, all handlers and schedules in `src/jobs/`. Emails never contain text that a stranger can choose |
| 11 to 15 | Passport only checks the access token. The CSRF token is our own signed double-submit. What belongs to the signed-in person is under `/me`. A login answers `signed-in` or `code-needed`. Refresh tokens are not stored |
| 16, 17 | One call does the edit rule: `files.set(tx, record, 'imageId', change)`. Links last 10 to 15 minutes |
| 18 | `src/platform/realtime/{define,realtime,realtime-server}.ts` and `src/api/define-event.ts`. A socket lives as long as its access token |
| 19, 20 | More endpoints: check a payment at once, close a payment problem, see everyone's orders. A request that was refused frees its key. The guide is `docs/payments.md` |
| 21 | The module is called `slides`, and works for every record with a document. Webhooks are not stored, they only make the worker look sooner |
| 22 | Also built: alerts for patterns in the history, a full disk and a wrong clock, a copy of all personal data, replacing the key for encrypted data, a [page for every alert](../../runbooks/alerts.md), and a [security checklist](../../iso27001/security-checklist.md) |
| Reviews | Three fresh reviewers read all the code: login and access, payments and files, database and deployment. They found no way around login, roles or ownership, and no way to charge twice or mark something as paid without the money. Everything else they found is corrected, most of it with a new test |
| Final checks | A clean copy was used like a real shop in a browser. A test server went through its first deploy, releases with visitors, a broken version, a leaked key and its own loss. This also corrected: commands that never ended when the key for logins was missing, a false warning after `npm run admin`, two tests that failed on a fast server, and tests that filled the memory of a PC |

## Global Constraints

- ESM, TypeScript `~6.0` strict. `experimentalDecorators` on, `emitDecoratorMetadata` off, so every `@Column` states its `type`.
- Relative imports with a `.js` suffix. No path aliases.
- Files are kebab-case. Tables are snake_case plural. Columns use the property name (camelCase), as in the existing backends.
- All times are UTC in the database and ISO 8601 in responses. Cron uses `APP_TIMEZONE` (default `Asia/Manila`).
- IDs are UUIDv7 in `char(36)`. Money is whole minor units in `bigint` plus a 3-letter currency.
- Responses: `{ success: true, message, data, meta? }` or `{ success: false, message, code, error, errors?, requestId }`.
- Never log or return: passwords, hashes, tokens, secrets, signed-link signatures.
- `.npmrc`: `min-release-age=7`, `strict-allow-scripts=true`, `engine-strict=true`, `save-exact=true`.
- Local ports: MySQL 3307, Redis 6380, Mailpit 1025/8025, API 4000. Port 3306 belongs to the MySQL already installed on this PC. Never connect to it.
- `APP_ENV` is `local | test | dev | staging | production`. Only `production` refuses the fake payment provider. `dev`, `staging` and `production` all refuse development secrets.
- No git commands. The owner hasn't asked for commits.

## Review Focus

1. Names with ñ, accents and emoji are saved and returned unchanged (Task 4).
2. A phone photo with a rotation flag is stored upright (Task 16).
3. `Juan@Gmail.com ` and `juan@gmail.com` are the same account (Task 11).
4. Two deploys running `db:migrate` at the same moment apply each file once (Task 5).
5. MySQL drops idle connections and the next request still works (Task 4).

## Shared interfaces (decided once, used everywhere)

```ts
// src/platform/context.ts
type Actor = { type: 'user' | 'job' | 'webhook' | 'system' | 'anonymous'; id: string | null };
interface RequestContext { requestId: string; actor: Actor; ip?: string; userAgent?: string; apiVersion?: string; sessionId?: string }
function runWithContext<T>(ctx: RequestContext, fn: () => T): T;
function getContext(): RequestContext;              // falls back to { actor: system }
function setActor(actor: Actor, sessionId?: string): void;

// src/platform/errors.ts
class AppError extends Error { constructor(status: number, code: string, message: string, opts?: { error?: Record<string, unknown>; fields?: { field: string; message: string }[]; headers?: Record<string, string>; cause?: unknown }) }

// src/platform/http/route.ts
type Access = 'public' | 'signed-in' | { permission: Permission; recentMfa?: boolean };
interface AuthContext { userId: string; sessionId: string; client: 'web' | 'mobile'; permissions: ReadonlySet<Permission>; mfaAt: Date | null }
function defineRoute(def: RouteDefinition): Route;  // method, path, summary, tag, access, limit?, params?, query?, body?, upload?, idempotent?, status?, response, list?, handler
function mountRoutes(router: Router, routes: Route[], deps: HttpDeps): void;

// src/platform/db/transaction.ts
function inTransaction<T>(ds: DataSource, fn: (tx: EntityManager) => Promise<T>): Promise<T>;
function lockById<E>(tx: EntityManager, entity: EntityClass<E>, id: string): Promise<E | null>;   // SELECT … FOR UPDATE
function updateMany<E>(tx, entity, where, changes): Promise<number>;   // reads rows first, so each is audited
function removeMany<E>(tx, entity, where): Promise<number>;

// src/platform/jobs/outbox.ts
class Outbox { add(tx: EntityManager, type: JobType, payload: JobPayload[JobType], opts?: { delayMs?: number }): Promise<void> }
function defineJob<T extends JobType>(type: T, handler: (payload: JobPayload[T], ctx: JobContext) => Promise<void>, opts?: { attempts?: number }): JobDefinition;
function defineSchedule(name: string, when: { every: number } | { cron: string }, handler: (ctx: JobContext) => Promise<Record<string, unknown> | void>): ScheduleDefinition;

// src/app/container.ts
interface Container { config: AppConfig; logger: Logger; db: DataSource; redis: Redis; outbox: Outbox; /* one property per service */ close(): Promise<void> }
function createContainer(config: AppConfig, overrides?: Partial<Container>): Promise<Container>;
```

## Stage 1: Foundation

### Task 1: Project setup

**Files:** `package.json`, `.npmrc`, `.nvmrc`, `tsconfig.json`, `tsconfig.build.json`, `eslint.config.js`, `.prettierrc.json`, `vitest.config.ts`, `.gitignore`, `.dockerignore`, `.editorconfig`, `.env.example`, `compose.yaml`, `docker/mysql/init/01-logins.sh`

- [x] `allowScripts` in `package.json` allows `esbuild` only and denies `@scarf/scarf` and `msgpackr-extract`.
- [x] `compose.yaml`: `mysql:8.4` on 3307 and `valkey/valkey:9-alpine` on 6380 (`noeviction`, password), `axllent/mailpit`. All bound to `127.0.0.1`.
- [x] `01-logins.sh` creates schemas `app`, `app_audit`, `app_trash` and three logins. `app_user`: read/write on `app`, only `SELECT, INSERT` on `app_audit`. `app_migrator`: everything on the three schemas. `app_maintenance`: `SELECT, DELETE` on `app_audit`, `SELECT, DROP` on `app_trash`.
- [x] Verify: `npm ci`, `npm run typecheck`, `npm run lint`, `npm test` all succeed on an empty project with one smoke test.

### Task 2: Settings, context, errors, logging

**Files:** `src/platform/config/{env,config}.ts`, `src/platform/{context,errors,crypto}.ts`, `src/platform/logging/logger.ts`; tests beside them in `tests/unit/platform/`

**Produces:** `loadConfig(env): AppConfig` (throws `ConfigError` listing every problem at once); `deriveKey(secret, purpose): Buffer` (HKDF-SHA256); `encrypt/decrypt(text, keyring)` (AES-256-GCM, output `v1.<keyId>.<iv>.<tag>.<data>`); `sha256Hex`, `hmacHex`, `safeEqual`; `createLogger(config)`.

- [x] `config.test.ts`: reports all missing values in one error; production rejects the example secrets, `PAYMENT_PROVIDERS=fake`, missing `TRUST_PROXY` and `http://` public URL; staging accepts `fake`; `PASSWORD_MIN_LENGTH=8` is rejected unless `MFA_REQUIRED=all`; error text never contains a secret's value.
- [x] `crypto.test.ts`: round trip; a changed byte fails; old key still decrypts after rotation; `safeEqual` is false, not an exception, for different lengths.
- [x] `context.test.ts`: two overlapping async flows never see each other's actor.
- [x] `logger.test.ts`: `password`, `authorization`, `cookie`, `token`, `set-cookie` and `?sig=` values are hidden at any depth; the request ID is on every line.

### Task 3: HTTP core, versioning, API docs, security headers

**Files:** `src/platform/http/{route,mount,respond,error-handler,request-context,security,rate-limit,cursor,openapi,versions}.ts`, `src/api/{index,health.routes}.ts`, `src/api/v1/index.ts`, `src/app/http-app.ts`, `scripts/openapi.ts`

**Produces:** `createHttpApp(container): Express`; `API_VERSIONS: ApiVersion[]` with `{ name: 'v1', routes, deprecatedAt?, sunsetAt?, guide? }`; `buildOpenApi(version): object` (3.1, from Zod's own JSON Schema output); `encodeCursor/decodeCursor`.

- [x] Order of middleware: request ID and context, access log, helmet, CORS, webhooks (raw body), JSON limit 100 KB, cookies, versioned routers, 404, error handler.
- [x] `envelope.test.ts`: success and error shapes match the spec; a thrown unknown error gives `500` `INTERNAL_ERROR` with no stack or message text; malformed JSON gives `400` `INVALID_JSON`; body over 100 KB gives `413`; `text/plain` body on a JSON route gives `415`.
- [x] `validation.test.ts`: unknown fields are refused with `VALIDATION_FAILED`; a response field not in the schema never leaves the server.
- [x] `versioning.test.ts`: `/api/v1/…` works; unknown version gives `404` `API_VERSION_UNKNOWN`; a deprecated version carries `Deprecation: @<unix seconds>` and `Sunset: <HTTP date>`; after sunset it gives `410` `API_VERSION_RETIRED`.
- [x] `security-headers.test.ts`: `nosniff`, strict CSP, no `X-Powered-By`; an unlisted origin gets no CORS header; `X-Forwarded-For` is ignored when the proxy setting is `none`.
- [x] `route-rules.test.ts`: every registered route states its access; the saved `openapi/v1.json` equals a fresh build.
- [x] `health.test.ts`: `/health/live` is always 200; `/health/ready` is 503 and names the failing part when the database or Redis is down.

### Task 4: Database core and test harness

**Files:** `src/platform/db/{base-entity,policy,data-source,transaction,entities}.ts`, `tests/support/{global-setup,database,app,factories}.ts`

**Produces:** `abstract class BaseEntity { id; createdAt; updatedAt }`; decorators `@Secret()`, `@Personal()`, `@NotAudited(reason)`, `@Encrypted()`; `createDataSource(config, login: 'app' | 'migrator' | 'maintenance')`; `useTestDatabase()` giving each test file its own three schemas and Redis prefix.

- [x] One MySQL and one Valkey container per run, with MySQL data in memory. `TEST_MYSQL_URL` and `TEST_REDIS_URL` can point to existing servers instead.
- [x] Tests: text with `Peña`, `Ångström` and `👍🏽` round-trips; a saved date comes back equal under `TZ=Asia/Manila`; after `KILL` of every pool connection the next query succeeds; strict SQL mode is on; `bigint` comes back as a safe number or an error, never a rounded value.

### Task 5: `db:sync` and `db:migrate`

**Files:** `src/platform/db/sync/{types,parse,renames,risk,read,trash,sync}.ts`, `src/platform/db/migrate/{split-sql,deletions,files,runner}.ts`, `src/platform/cli/{prompt,args}.ts`, `src/cli/{db-sync,db-migrate,db-status}.ts`

**Produces:**

```ts
type SchemaChange =
  | { kind: 'create-table' | 'drop-table'; table: string; sql: string[] }
  | { kind: 'add-column' | 'drop-column'; table: string; column: string; definition?: string; sql: string[] }
  | { kind: 'modify-column'; table: string; column: string; definition: string; sql: string[] }
  | { kind: 'rename-column'; table: string; column: string; newName: string; sql: string[] }
  | { kind: 'add-index' | 'drop-index' | 'add-foreign-key' | 'drop-foreign-key'; table: string; name: string; sql: string[] }
  | { kind: 'other'; sql: string[] };
type Risk = { level: 'safe' } | { level: 'confirm'; reason: string; rows: number | null } | { level: 'delete'; name: string; rows: number };
interface Prompter { interactive: boolean; confirm(question: string): Promise<boolean>; typeName(question: string, expected: string): Promise<boolean> }
function parseChanges(sql: string[]): SchemaChange[];           // DROP + ADD of one column becomes modify-column
function syncDatabase(opts: { ds; config; prompter; check?: boolean; deletes?: string[]; renames?: string[]; name?: string; now?: Date }): Promise<SyncResult>;
function splitSql(text: string): string[];
function findDeletions(statements: string[]): string[];         // DROP TABLE/COLUMN, TRUNCATE, DELETE, move to trash
function runMigrations(opts: { ds; dir; appliedBy; deletes?: string[]; prompter; planOnly?: boolean }): Promise<MigrateResult>;
```

- [x] History lives in `app_audit.schema_migrations`: name, checksum, statements total and done, start, finish, applied by. The app's login can read it but not change it.
- [x] `parse.test.ts`, `split-sql.test.ts`, `renames.test.ts`, `deletions.test.ts`: pure functions, no database. Quotes, comments and `;` inside strings are handled. Any statement the parser doesn't know becomes `other`, which always asks.
- [x] `db-sync.int.test.ts` against real MySQL:
  - new table and new optional column are added without a question, and one SQL file is written
  - `varchar(50)` to `varchar(200)` keeps every value
  - `varchar(200)` to `varchar(5)` asks and reports the number of rows that don't fit; answering no changes nothing
  - required column without a default on a table with rows asks
  - rename answered yes keeps the data; answered no leaves the old column
  - deleting a column: wrong name typed keeps it; right name deletes it, and the values are in `app_trash`
  - deleting a table moves it to `app_trash`; refused while another table points to it
  - not interactive: deletion refused with exit code 1 unless `--delete users.nickname` is given
  - `--check` changes nothing and exits 1 when there is a difference
  - on `dev`, `staging` and `production` only `--check` is allowed
- [x] `db-migrate.int.test.ts`: files run in order and once; an edited file that already ran is refused; a failure at statement 3 of 5 resumes at 3; a file that deletes something its header doesn't declare is refused; two runs at once apply each file once; the app's login can't `CREATE`, `ALTER` or `DROP`.

### Task 6: CI/CD for dev, staging and prod

**Files:** `.github/workflows/{ci,security,release,_deploy}.yml`, `.github/{dependabot.yml,pull_request_template.md}`, `deploy/{release.sh,rollback.sh}`, `ecosystem.config.cjs`, `Dockerfile`, `docs/deploy.md`

- [x] `release.yml`: merge to `main` builds one archive, then `dev`, then `staging`. A `prod-*` tag finds the archive by commit and stops unless that commit has a successful staging deployment. `workflow_dispatch` has `environment`, `commit` and `confirm_delete`.
- [x] `_deploy.yml` takes `environment` and `commit`. It uses plain `ssh`/`scp` with a pinned host key from the environment's secrets. All actions are pinned to a commit hash.
- [x] `release.sh`: unpack to `releases/<commit>`, `npm ci --omit=dev`, link shared `.env`, `secrets`, `storage`, show pending migrations, back up (staging and prod), migrate, switch the `current` link, `pm2 startOrReload`, wait up to 60 seconds for `/health/ready` to report the new commit. On failure switch back, reload and exit 1. Keep 5 releases.
- [x] `release.test.sh` runs `release.sh` with a stand-in `pm2` and health endpoint: success switches the link; a failing health check restores the old one; an undeclared deletion stops before the switch.

## Stage 2: Audit trail

### Task 7: Automatic entries

**Files:** `src/modules/audit/{audit-log.entity,audit.subscriber,audit-values,audit.service}.ts`

**Produces:** `AuditService.record(tx, { action, entity?, entityId?, details? })` for events that aren't table changes; `AUDIT_ACTIONS`.

- [x] Table `audit_logs` in the audit schema: `seq bigint` auto increment, `id`, `occurredAt(3)`, `actorType`, `actorId`, `action`, `entity`, `entityId`, `changes json`, `details json`, `ip`, `userAgent`, `requestId`, `apiVersion`, `sessionId`.
- [x] Tests: create, update and delete leave one entry each with old and new values; `@Secret` shows `[secret]`, `@Personal` is masked (`j***@gmail.com`); a rolled-back change leaves none; bulk `update()`/`delete()` on an audited table throws `UNAUDITED_WRITE` and rolls back; `updateMany` writes one entry per row; the app's login can't update or delete entries; every entity is audited or has a written reason; a column named like a password, token, otp, pin, card or secret without `@Secret` fails; no foreign key cascades.

### Task 8: Digest and retention

**Files:** `src/modules/audit/{audit-digest.entity,digest,retention}.ts`, `src/cli/audit-verify.ts`

- [x] Each digest covers a `seq` range and holds an HMAC over its rows and the previous digest. `npm run audit:verify` names the first range that doesn't match. Retention deletes whole ranges with the maintenance login and marks their digests `expired`.
- [x] Tests: an edited row, a deleted row and an inserted row are each detected; after retention the rest still verifies.

## Stage 3: Worker

### Task 9: Outbox, queue, schedules

**Files:** `src/platform/jobs/{types,outbox-message.entity,outbox,queue,worker,job-run.entity,schedules}.ts`, `src/main-worker.ts`

- [x] The outbox row's ID is the BullMQ job ID, so relaying twice adds one job. The relay runs right after commit and again every 5 seconds for anything missed. Rows are claimed with `SKIP LOCKED`.
- [x] Tests: a rolled-back transaction sends nothing; a crash between commit and relay still delivers; two workers run a schedule once; a failing job retries with growing delays, then is recorded as failed and raises an alert; shutdown waits for the running job.

### Task 10: Email and alerts

**Files:** `src/modules/notifications/{mailer,templates,notifications.jobs,alerts}.ts`

- [x] Templates: verify email, reset password, invitation, new device, password changed, security alert. Text and HTML, values escaped.
- [x] `AlertService.raise(kind, details)` mails `ALERT_EMAIL` at most once per kind per 15 minutes. If Redis is down it sends directly.
- [x] Tests: `<script>` in a name is escaped; an alert storm sends one email; the Redis-down alert is sent.

## Stage 4: Login and access

### Task 11: Users, passwords, roles

**Files:** `src/modules/users/{user.entity,users.service}.ts`, `src/modules/auth/{passwords,common-passwords}.ts`, `src/modules/roles/{permissions,role.entity,role-permission.entity,user-role.entity,roles.service,seed}.ts`

**Produces:** `hashPassword(plain)`, `verifyPassword(plain, stored): { ok, needsRehash }` (argon2id, 19456 KiB, 2 passes, 1 lane, PHC string); `PERMISSIONS`; `RolesService.permissionsFor(userId)`.

- [x] Tests: 14 characters refused and 15 accepted; over 128 refused; common password refused; spaces and emoji allowed; email is trimmed and lower-cased and unique; changing a role takes effect on the next request; the last admin can't be removed or disabled.

### Task 12: Tokens, sessions, web and mobile login, CSRF

**Files:** `src/modules/auth/{keys,tokens,session.entity,sessions,passport,cookies,csrf,auth.service}.ts`, `src/api/v1/auth.{routes,schemas}.ts`, `src/api/well-known.routes.ts`, `src/cli/keys-rotate.ts`

- [x] Access token: RS256, 10 minutes, claims `iss aud sub sid jti iat exp`, header `kid`. Refresh token: `HMAC(secret, sessionId | counter | salt)`, only its hash stored, 30 days.
- [x] Web cookies: `__Host-access` and `__Host-refresh` (HttpOnly, Secure, SameSite=Lax), `__Host-csrf` (readable). Without the prefix when `APP_ENV=local`.
- [x] Tests: `alg: none`, HS256 signed with the public key, wrong issuer, wrong audience, expired and unknown `kid` are all refused; logout works on the next request; refresh twice within 10 seconds returns the same token; after that the session ends and an alert is raised; cookie and Bearer together give `400`; web `POST` without a CSRF token, with another session's token, or with `Sec-Fetch-Site: cross-site` gives `403`; mobile needs none; login answers the same for a wrong password and an unknown email, with similar timing; 5 failures per account in 15 minutes give `429`.

### Task 13: Sign-up, email links, password changes

**Files:** `src/modules/auth/{one-time-token.entity,one-time-tokens,account.service}.ts`, additions to `auth.routes.ts`

- [x] Tests: `SIGNUP_MODE=invite` refuses open sign-up; a link works once and expires (verify 24 hours, reset 30 minutes, invite 7 days); reset and password change end all other sessions; "forgot password" answers the same for unknown emails.

### Task 14: MFA and recent checks

**Files:** `src/modules/auth/{mfa,recovery-code.entity}.ts`, additions to `auth.routes.ts`

- [x] Tests: a code can't be used twice; 10 recovery codes, each once; a role that needs MFA can do nothing except set it up; `recentMfa` routes give `403` `MFA_REQUIRED` after 5 minutes; turning MFA off needs the password and a code.

### Task 15: User, role, session and audit endpoints

**Files:** `src/api/v1/{users,roles,sessions,audit}.{routes,schemas}.ts`

- [x] Tests: for every route with `:id`, another user's record gives `404`; a user can't raise their own role; audit search filters by actor, record, action and date; exporting it is itself logged.

## Stage 5: Files

### Task 16: Storage and uploads

**Files:** `src/platform/storage/{storage,disk-storage,s3-storage,signed-links}.ts`, `src/modules/files/{file.entity,inspect,images,virus-scan,files.service}.ts`, `src/platform/http/upload.ts`, `src/api/files.routes.ts`

- [x] Tests: the type comes from content, so HTML named `.jpg` is refused; a 50,000 × 50,000 PNG is refused before decoding; GPS data is gone; a photo with a rotation flag is stored upright; `../` in a name has no effect; a changed or expired link gives `403`; temporary files are always removed; disk and S3 drivers pass the same tests.

### Task 17: Edit rule, sample module, `new:module`

**Files:** `src/modules/files/{attachments,files.jobs}.ts`, `src/modules/sample/{product.entity,products.service,order.entity,orders.service}.ts`, `src/api/v1/{products,orders}.{routes,schemas}.ts`, `scripts/new-module.ts`

**Produces:** `Attachments.apply(tx, { ownerType, ownerId, slot, current, change }): Promise<string | null>` where `change` is `undefined` (keep), `null` (remove) or an uploaded file.

- [x] Tests: each row of the table in spec section 10; two edits at once leave one file; the nightly cleanup skips files newer than 24 hours; `new:module invoices` creates code that passes type check, lint and its own tests.

## Stage 6: Realtime

### Task 18: Sockets

**Files:** `src/platform/realtime/{server,auth,events,publisher}.ts`

- [x] Namespace `/v1`, WebSocket only. `Realtime.toUser(userId, event, payload)` works from API and worker.
- [x] Tests: no token, a bad origin or an ended session is refused; logout closes the socket; user A never receives user B's event; an invalid or too frequent event is refused; two API processes deliver to each other's users.

## Stage 7: Payments

### Task 19: Idempotency, checkout, webhooks

**Files:** `src/platform/http/idempotency.ts`, `src/modules/payments/{payment.entity,refund.entity,payment-event.entity,provider,fake-provider,payables,payments.service,payment-states}.ts`, `src/platform/http/webhooks.ts`, `src/api/v1/payments.{routes,schemas}.ts`, `src/api/webhooks.routes.ts`

**Produces:**

```ts
interface PaymentProvider {
  name: string;
  createCheckout(i: { reference: string; amount: number; currency: string; description: string; successUrl: string; cancelUrl: string; expiresAt: Date; idempotencyKey: string }): Promise<{ providerId: string; url: string }>;
  closeCheckout(providerId: string): Promise<'closed' | 'already-paid'>;
  findByReference(reference: string): Promise<ProviderPayment | null>;
  refund(i: { providerId: string; reference: string; amount: number; idempotencyKey: string }): Promise<{ providerId: string; status: RefundStatus }>;
  findRefund(reference: string): Promise<ProviderRefund | null>;
  verifyWebhook(i: { rawBody: Buffer; headers: IncomingHttpHeaders }): { eventId: string; type: string; reference: string | null; livemode: boolean };  // throws on a bad signature
}
interface Payable { describe(id: string, auth: AuthContext): Promise<{ amount: number; currency: string; description: string }>; markPaid(tx: EntityManager, id: string, paymentId: string): Promise<'paid' | 'already-paid' | 'closed'> }
```

- [x] One open payment per order: unique index on `(payableType, payableId, openSlot)`, where `openSlot` is `1` while open and `NULL` after.
- [x] Tests: every row of the idempotency table in spec section 11; the same request 20 times at once creates one payment; the same webhook 20 times at once marks the order paid once; a wrong amount, currency or mode is not marked paid and raises an alert; a client-sent price is refused as an unknown field; provider times out after creating the checkout and the retry finds it.

### Task 20: Refunds, checks, sample order

**Files:** `src/modules/payments/{refunds.service,payments.jobs}.ts`, additions to routes

- [x] Tests: refunds can't exceed the paid amount, even 20 at once; without MFA `403`; a stored event left unhandled is picked up; pending payments and refunds are checked; an unfinished payment closes after 30 minutes; a late payment for a closed order is flagged for refund.

## Stage 8: Doc Render

### Task 21: Client, jobs, webhook, endpoints

**Files:** `src/modules/doc-render/{client,doc-render.entity,doc-render.service,doc-render.jobs}.ts`, `src/api/v1/documents.{routes,schemas}.ts`, `tests/support/fake-doc-render.ts`

- [x] Tests against the fake server: 200 and 202 paths; `429` waits for `Retry-After`; expired conversion is converted again; a replaced file clears the old ID; a failed file isn't retried in a loop; two viewers cause one conversion; links are cached for less than they last; the webhook alone never changes the status.

## Stage 9: ISO, backup, final checks

### Task 22: Evidence, runbooks, backup, alerts, review

**Files:** `docs/iso27001/{control-map,responsibilities}.md`, `docs/runbooks/{leaked-key,stolen-account,failed-webhooks,restore-backup,database-change}.md`, `src/cli/{iso-evidence,access-review,db-backup,db-restore-test}.ts`, `src/modules/audit/security-alerts.ts`, `README.md`, `docs/{getting-started,adding-a-feature,adding-a-payment-provider}.md`

- [x] Tests carry ISO control numbers in their names (`[ISO 8.5]`), and `iso:evidence` groups results by them.
- [x] Backup is encrypted, and the restore test loads it into a scratch schema and compares row counts.
- [x] Final: full test run on Node 24 and 26, `npm audit`, Docker image build, `npm ci && npm run setup && npm run dev` from a clean copy, and a security review of the whole code by a fresh reviewer.

## Stage 10: Mobile app

In a plan of its own: [push notifications, inbox and links that open the app](2026-12-17-mobile-app.md).
