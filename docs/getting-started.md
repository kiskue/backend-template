# Getting started

## A new project

1. On GitHub choose **Use this template**, or copy the folder, but without `.git`, `node_modules`, `.env`, `secrets` and `storage` at the top. (`src/platform/storage` is code, so you need that one.)
2. Name the folder after your project, for example `my-shop`, and set the same `name` in `package.json`. It becomes `APP_NAME` in your settings. Never change that later, because files, jobs, backups and the database belong to it. `APP_TITLE` is the name that people see.
3. Install and prepare everything:

   ```bash
   npm ci
   npm run setup
   npm run dev
   ```

`setup` makes a `.env` with new random secrets, starts MySQL, Redis and a test mailbox in Docker, creates the tables, and prints the password of the first admin **once**. If another project already uses a port, it takes the next free one. You can run it again at any time, and it keeps what is there.

Products, orders and documents are samples. Look at how they work, then delete them with `npm run remove:sample`, at the latest before the first deploy. It changes the first SQL file, and no file may change once it ran on a server.

## Look around

Open the address of the API docs that `setup` printed. To try the endpoints there:

1. Send `POST /auth/login` with `"client": "mobile"` and the admin's email and password.
2. Click **Authorize** and paste the `accessToken` from the answer. It works for 10 minutes.
3. Admins must set up two-step sign-in first: `POST /me/mfa/setup`, add the key to an authenticator app, and send its code to `POST /me/mfa/confirm`.

All emails arrive in the test mailbox, whose address `setup` also printed. No email leaves your PC.

## Every day

| You want to | Do this |
|---|---|
| Add a feature | `npm run new:module ...`, see [adding a feature](adding-a-feature.md) |
| Change a table | Change the entity, then `npm run db:sync` |
| Get the changes of someone else | `npm ci`, then `npm run db:migrate` |
| Check your work | `npm run check`. The tests start their own database in Docker, so yours isn't touched |
| Release | Merge to `main`. See [deploying](deploy.md) |

## Settings to decide before the first release

| Setting | Question |
|---|---|
| `SIGNUP_MODE` | May anyone make an account, or only people you invite? |
| `MFA_REQUIRED` | Does everyone need two-step sign-in, or only people with sensitive permissions? |
| `PAYMENT_PROVIDERS` | Who takes the payments? Empty when the project has none |
| `WEB_URL` | Where do links in emails lead: to a website, or straight to a mobile app? See [links in emails](mobile-app.md#links-in-emails) |
| `PUSH_PROVIDER` | Does a mobile app need pushes? See [the mobile app](mobile-app.md#pushes) |
| `APP_TIMEZONE` | In which time zone do the scheduled jobs run? |
| `AUDIT_RETENTION_DAYS` | How long must you keep the history? Ask whoever knows your contracts and laws |

`.env.example` explains every setting.

## When something doesn't work

| You see | Do this |
|---|---|
| Docker could not start them | Open Docker Desktop and wait until it is ready |
| A list of settings that are wrong | Correct them in `.env`. Compare it with `.env.example`, which may have new ones |
| The database is behind the code | `npm run db:migrate`, or `npm run db:sync` after your own change |
| No signing key | `npm run keys:rotate` |
| You forgot the admin's password or lost the phone | `npm run admin -- --email admin@example.com` prints a link |
| A package can't be installed because it is too new | That is on purpose. New versions wait 7 days, because most bad packages are found within that time. For a security fix, see [a package has a known vulnerability](runbooks/vulnerable-package.md) |
| You want to start over | `docker compose down --volumes` deletes the local database. Delete `.env`, then run `npm run setup` |
