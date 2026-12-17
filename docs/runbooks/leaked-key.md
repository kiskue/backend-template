# A key or password leaked

Somebody may have a secret who should not: it was in a message, a screenshot, a repository, on a lost laptop, or with someone who left. Don't wait until you are sure. Replacing a secret takes minutes.

1. **Replace it** as described below, first on production.
2. **Switch off the old one** where it was made, for example at the payment provider.
3. **Look at what happened with it.** Search the history from the day it leaked, with `GET /audit-logs?from=...`, and the logs of the provider.
4. **Write down** when it leaked, when you replaced it, and what you found. For ISO 27001 that is an incident (A 5.26).
5. If someone may have seen personal data, go on with [when personal data was seen](stolen-account.md#when-personal-data-was-seen).

Deleting it from a repository is not enough. It stays in the history and in every copy.

## All keys and secrets

Secrets are in `shared/.env` on each server, and every environment has its own. After a change: `pm2 restart all`.

| Secret | What someone can do with it | How to replace it | What people notice |
|---|---|---|---|
| Keys in `shared/secrets/jwt` | Sign in as anyone | `node dist/cli/keys-rotate.js --leaked`, then `pm2 restart all` | Nothing |
| `APP_SECRET` | Make login tokens and links to files | A new one from `openssl rand -hex 24` | Everyone signs in again. Recovery codes stop working, so people need to make new ones |
| `DATA_ENCRYPTION_KEYS` | With a copy of the database: read what is encrypted, and open backups | See [below](#the-key-for-encrypted-data) | Nothing |
| `DB_PASSWORD`, `DB_MIGRATOR_PASSWORD`, `DB_MAINTENANCE_PASSWORD` | Read or change the database, from the server or wherever MySQL can be reached | Change them in `.env`, then run `db-create.js`, see [below](#database-passwords) | Nothing |
| `REDIS_URL` | Reset rate limits, stop jobs, read links to slides | Change `requirepass` in the Redis configuration and the password in `.env`. Restart Redis, then the app | A few seconds without live updates |
| `SMTP_PASSWORD` | Send email in your name | At your mail provider | Nothing |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Read and delete uploaded files | At your storage provider: make a second key, change `.env`, restart, delete the first key | Nothing |
| Keys of a payment provider | Depends on the provider, often refunds | In its dashboard. Change its webhook secret too | Payments may take up to 10 minutes longer |
| `DOC_RENDER_API_KEY`, `DOC_RENDER_WEBHOOK_SECRET` | Use up your conversions | Ask the person who runs Doc Render | Nothing |
| `EXPO_ACCESS_TOKEN` | Send pushes in your name. With the token of an owner or developer also release a changed app, so look at the updates and builds of your Expo project too | Delete it at [expo.dev/settings/access-tokens](https://expo.dev/settings/access-tokens) and make a new one, see [the mobile app](../mobile-app.md#pushes) | Pushes arrive a few minutes later |
| `SSH_KEY` in GitHub | Control the server as the user that runs the app | Make a new key pair. Replace the line in `~/.ssh/authorized_keys` on the server, then the secret in GitHub. Afterwards replace everything in `shared/.env` too | Nothing |
| `DISCORD_WEBHOOK_URL` in GitHub | Post in your channel | Delete the webhook in Discord and make a new one | Nothing |
| Someone's password or phone | What that person may do | See [an account was stolen](stolen-account.md) | |

Run the commands in `/srv/shop/current`.

### The key for encrypted data

It encrypts the secrets of authenticator apps, the push tokens of phones, waiting jobs and saved answers in the database. It also encrypts backups and signs the audit trail.

1. Make a new key with `openssl rand -base64 32` and put it **in front** of the old one:

   ```
   DATA_ENCRYPTION_KEYS=k2:<the new key>,k1:<the old key>
   ```

2. `pm2 restart all`
3. `node dist/cli/keys-rotate.js --data` encrypts everything in the database again. The app keeps running.
4. Save the new key in your password manager.
5. Make a new backup with `node dist/cli/db-backup.js`. If someone may also have an old backup, its contents are no longer secret.

**Keep the old key.** Old backups can't be opened without it, and the older part of the audit trail can't be checked. You can remove it once the last backup and the last entry from its time are gone, usually after `AUDIT_RETENTION_DAYS`.

If someone may have had a copy of the database **and** the key, they can make the codes of everyone's authenticator app. Then also turn off two-step sign-in for staff with `DELETE /users/:id/mfa`, so that they set it up again.

### Database passwords

1. Put the new passwords in `shared/.env`.
2. Set them in MySQL, for every address that these logins work from. This uses the administrator of MySQL only for this command:

   ```bash
   read -rsp 'MySQL administrator password: ' DB_ADMIN_PASSWORD && export DB_ADMIN_PASSWORD
   DB_ADMIN_USER=root node dist/cli/db-create.js; unset DB_ADMIN_PASSWORD
   ```

3. `pm2 restart all`. Connections that were open keep working until then.

## Once a year, without a leak

Replace the key that signs logins with `node dist/cli/keys-rotate.js`, and the database, Redis and provider passwords as above. Do it at once when somebody who knew them leaves.
