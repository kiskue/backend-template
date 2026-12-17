# Deploying

Every release goes **dev, then staging, then prod**. It is built once, and that same build moves through all three.

| You do this | GitHub does this |
|---|---|
| Open a pull request | Runs all checks. Deploys nothing |
| Merge it to `main` | Builds, deploys to **dev**, and when dev is healthy to **staging** |
| Push a tag that starts with `prod-` | Deploys to **prod**, only if that exact build passed staging |

```bash
git tag prod-2026.12.16 && git push origin prod-2026.12.16
```

## What happens on the server

`deploy/release.sh` runs these steps and stops at the first one that fails:

1. Checks that this server belongs to the environment being deployed.
2. Unpacks the build next to the running one and installs its packages.
3. Shows the database changes, backs up the database (staging and prod), and runs the changes.
4. Starts the new version on a spare port and waits until it is healthy.
5. Switches PM2 to the new version, one process at a time.
6. Waits until the live address is healthy. If it isn't, it goes back to the previous version.

Up to and including step 4, the running version isn't touched, so a build that doesn't start causes no downtime.
If a build passes step 4 and still crashes after the switch, the API is down until it has gone back, usually under a minute.

The script finishes even when GitHub loses the connection to the server. The deploy is then red in GitHub, and `/srv/shop/deploy.log` on the server says how it ended.

## Deleting a table or column

Dev and staging accept deletions that the SQL file names. Prod doesn't: the deploy stops before changing anything and prints the names. To go ahead:

1. Check that no running version still uses the table or column.
2. In GitHub open **Actions → Release → Run workflow**.
3. Enter the commit and the exact names, for example `items.nickname old_orders`.

Deleted tables and columns stay in the `_trash` schema for 30 days (`TRASH_RETENTION_DAYS`).

When a change fails, see [a database change failed](runbooks/database-change.md).

## Going back to an earlier version

Use **Actions → Release → Run workflow** with the commit of the earlier version. Builds are kept for 90 days.

Going back changes the code, not the database. That is safe as long as changes to the database follow the rule in [adding-a-feature.md](adding-a-feature.md): first stop using a column, delete it one release later.

## Setting up a server

Do this once for each environment. The examples use `/srv/shop`.

Before the very first deploy, delete the samples with `npm run remove:sample`. It changes the first SQL file, which must stay as it is once it ran on a server.

1. Install the Node.js version in `.nvmrc` for all users, for example from NodeSource. A deploy doesn't find one that was installed with `nvm`. Also install PM2 (`npm i -g pm2`, then `pm2 startup`), MySQL 8.4, Redis or Valkey, and nginx. Run `sudo timedatectl set-ntp true`, because logins need the right time.
2. Set these in the Redis configuration: `requirepass`, `maxmemory-policy noeviction` and `appendonly yes`.
3. Create the app folder and its settings. Start from `.env.example`, and use new secrets for every environment:

   ```bash
   mkdir -p /srv/shop/shared
   nano /srv/shop/shared/.env
   chmod 600 /srv/shop/shared/.env
   ```

   | Setting | Value |
   |---|---|
   | `APP_NAME` | The name of your project, such as `shop`. Never change it later: files, jobs, backups and the database belong to it. `APP_TITLE` is what people see |
   | `APP_ENV` | `dev`, `staging` or `production` |
   | `PUBLIC_URL` | The https address of this API |
   | `WEB_ORIGINS` | The addresses of your web front ends. Empty when there are none |
   | `WEB_URL` | Where links in emails lead, if that isn't the first of `WEB_ORIGINS`. With only a mobile app, the same as `PUBLIC_URL`: see [the mobile app](mobile-app.md#links-in-emails) |
   | `TRUST_PROXY` | `loopback` for nginx on the same server |
   | `DB_PORT`, `REDIS_URL` | Usually ports 3306 and 6379 |
   | `DB_HOST` with `DB_TLS=on` | The name that is in the certificate of MySQL, not its IP address |
   | Every password, secret and key | `openssl rand -hex 24`, and for the key in `DATA_ENCRYPTION_KEYS` `openssl rand -base64 32` |

   The app refuses to start with development values and lists everything that is wrong.

   **If another environment or project is on the same server**, also give this one its own `PORT`, `DB_NAME`, `DB_USER`, `DB_MIGRATOR_USER` and `DB_MAINTENANCE_USER`. A database remembers which project and environment it belongs to, and refuses all others.

4. Add the settings in the next section to GitHub and start a deploy. The first one uploads the build and then stops, because there is no database yet.
5. On the server, create the database. It asks for the MySQL administrator's password:

   ```bash
   bash /srv/shop/incoming/first-time.sh /srv/shop
   ```

   On Ubuntu, MySQL's `root` has no password and only works with `sudo mysql`. Then make an administrator for this step there, and delete it afterwards:

   ```sql
   CREATE USER 'setup'@'localhost' IDENTIFIED BY 'a long password';
   GRANT ALL PRIVILEGES ON *.* TO 'setup'@'localhost' WITH GRANT OPTION;
   -- afterwards
   DROP USER 'setup'@'localhost';
   ```

   If you then see `Access denied for user 'setup'@'127.0.0.1'`, this MySQL doesn't look up names. Write `127.0.0.1` instead of `localhost` here.

   When MySQL is on another server, write `FROM_HOST=10.0.0.5` with the address of this server in front of `bash`. The logins of the app then only work from here.

6. Run the failed deploy again.
7. Create the first admin. This prints a link to choose a password, and the API then asks for two-step sign-in:

   ```bash
   cd /srv/shop/current && node dist/cli/admin.js --email you@company.com --name "Your Name"
   ```

   The same command helps an admin who lost the password, the phone and the recovery codes.

**Keep a copy of `DATA_ENCRYPTION_KEYS` outside the server**, for example in a password manager. Without it, encrypted columns and backups can't be read.

### Backups

Every night and before each release, the server saves an encrypted copy of the database in `/srv/shop/shared/storage/backups`. You get an email when that didn't work for a day. The uploaded files are next to it, in `/srv/shop/shared/storage/files`.

**Copy both to another place every day.** Let another machine fetch them, so that somebody who breaks into this server can't delete the copies too. This line for its `crontab` never overwrites a file it already has:

```
30 2 * * * rsync -a --ignore-existing --exclude tmp --exclude '*.part' shop@203.0.113.10:/srv/shop/shared/storage/ /backups/shop/
```

It never deletes anything either, so remove old backups there from time to time. With `STORAGE_DRIVER=s3`, turn on versioning for the bucket instead of copying the files.

Two things to check:

- **PM2 runs as root** (`PM2_COMMAND=sudo pm2`): the nightly backups then belong to root, and another user can't read them. So fetch them as root, or better, run PM2 as the app's user.
- **Several servers in one environment:** each night, one of them makes the backup. So fetch from every server, or set `BACKUP_DIR` to a folder that they share.

To bring something back, see [data is lost, or the server is](runbooks/restore-backup.md).

### Logs

PM2 writes the logs to `~/.pm2/logs` and never deletes them, so one day they would fill the disk. Save this as `/etc/logrotate.d/shop`, with the user that runs PM2. Every day then gets a new file, and 14 old ones are kept:

```
/home/shop/.pm2/logs/*.log {
  su shop shop
  daily
  rotate 14
  compress
  delaycompress
  copytruncate
  missingok
  notifempty
}
```

Try it with `sudo logrotate --force /etc/logrotate.d/shop`. If PM2 runs as root, the folder is `/root/.pm2/logs`, and the line with `su` goes away. For an ISO audit, also [send the logs to another server](iso27001/responsibilities.md#once-before-the-first-audit).

### The key that signs logins

The first deploy creates it in `/srv/shop/shared/secrets/jwt`, where only the app's user can read it. Replace it once a year, and whenever someone who could read it leaves:

```bash
cd /srv/shop/current && node dist/cli/keys-rotate.js
```

Nobody is signed out. If someone else may have the key, add `--leaked` and run `pm2 restart all` right after it.

It doesn't need a backup. Without it, run the same command to make a new one, and people continue where they were.

**With several API servers in one environment**, all of them need the same files. Copy the folder to a new server before its first deploy, and to each server within 4 minutes of making a new key. They also need the same `APP_SECRET` and `DATA_ENCRYPTION_KEYS`.

### Uploaded files

They are in `/srv/shop/shared/storage/files`. The database only knows their names.

**With several API servers in one environment**, use S3 instead, because each server only sees its own disk. Make a private bucket and set `STORAGE_DRIVER=s3` and the `S3_...` settings from `.env.example`. If a web front end reads files with JavaScript instead of showing them in `<img>`, also allow its address in the CORS rules of the bucket.

**To check documents for viruses**, run ClamAV, which needs about 2 GB of memory, and set `CLAMAV_URL=tcp://127.0.0.1:3310`:

```bash
docker run -d --name clamav --restart unless-stopped -p 127.0.0.1:3310:3310 clamav/clamav:stable
```

While it is down, documents are refused. Images don't need it, because only their pixels are kept.

### nginx

Save this as a file in `/etc/nginx/sites-available`, with your own names, and link to it from `sites-enabled`. nginx before 1.25, such as the one in Ubuntu 24.04, doesn't know `http2 on`. There, delete that line and write `listen 443 ssl http2;` (`nginx -v` shows the version):

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' ''; }
# Links to files have their key after the "?", and searches have names and email addresses there
log_format without_query '$remote_addr [$time_iso8601] "$request_method $uri" $status $body_bytes_sent $request_time "$http_user_agent"';

server {
  listen 443 ssl;
  http2 on;
  server_name api.example.com;
  # ssl_certificate and ssl_certificate_key, for example from certbot

  access_log /var/log/nginx/shop.log without_query;
  client_max_body_size 55m;

  location / {
    proxy_pass http://127.0.0.1:4000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # For realtime
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 120s;
  }
}
```

Every person with a live app keeps a socket open, which takes two of nginx's connections. Ubuntu's default of 768 is enough for about 380 people per CPU core. For more, raise `worker_connections` in `nginx.conf`, and set `worker_rlimit_nofile` to twice that number.

## Setting up GitHub

Create the environments `dev`, `staging` and `production` under **Settings → Environments**, and give each its own values:

| Name | Kind | Value |
|---|---|---|
| `SSH_HOST`, `SSH_USER` | Secret | The server and the user that runs the app |
| `SSH_KEY` | Secret | A private key used only for deploying |
| `SSH_KNOWN_HOSTS` | Secret | The output of `ssh-keyscan your-server`. Compare its fingerprint with the server first |
| `APP_DIR` | Variable | `/srv/shop` |
| `SSH_PORT` | Variable, optional | Default `22` |
| `PM2_COMMAND` | Variable, optional | `sudo pm2` if PM2 runs as root. Default `pm2` |
| `DISCORD_WEBHOOK_URL` | Secret, optional | Posts the result of each deploy |

**GitHub Free with a private repository** can't store values per environment. Store them in the repository instead, with the environment's name in front: `DEV_SSH_HOST`, `STAGING_SSH_HOST`, `PRODUCTION_SSH_HOST` and so on.

Then close the two ways around the checks. Without this, everyone who can push can put anything on production:

1. Under **Settings → Rules**, protect `main` and the tags `prod-*`: require a pull request and the checks for `main`, and limit who can create the tags.
2. In each environment, set **Deployment branches and tags** to selected ones: only `main` for dev and staging, and `main` and `prod-*` for production. For a private repository this needs GitHub Pro or Team.

Last, turn on **Dependabot security updates** under **Settings → Advanced Security**. GitHub then suggests security fixes without waiting for the weekly updates. See [a package has a known vulnerability](runbooks/vulnerable-package.md).

### More than one server per environment

1. Name the extra environment after the first, for example `staging_cebu` or `production_cebu`, and give it its own values.
2. In `.github/workflows/release.yml`, copy the `staging` or `production` job under that name and change `environment`.
3. If both servers use the same database, they also need the same `APP_NAME`, `APP_SECRET`, `DATA_ENCRYPTION_KEYS`, `shared/secrets`, Redis and S3 bucket. Give each a host name of its own (`hostname`), because a deploy looks for the worker with that name.

Prod waits until every staging server has passed.

## Docker instead of PM2

`docker build --build-arg COMMIT=$(git rev-parse HEAD) --tag shop .` makes one image for everything. Start each of these commands like this:

```bash
docker run --rm --network host --env-file /srv/shop/shared/.env \
  -v shop-storage:/app/storage -v shop-secrets:/app/secrets shop node dist/cli/db-migrate.js
```

| When | Command | Purpose |
|---|---|---|
| Once | `node dist/cli/keys-rotate.js --if-missing` | Makes the key that signs logins |
| Once | `node dist/cli/db-create.js`, with `-e DB_ADMIN_USER=... -e DB_ADMIN_PASSWORD=...` before `shop` | Creates the database and its logins |
| Each new version | `node dist/cli/db-backup.js` | Saves the database first |
| Each new version | `node dist/cli/db-migrate.js` | Then changes it. Start the new version only when this worked |
| Always | `node --enable-source-maps dist/main-api.js` | The API (default) |
| Always | `node --enable-source-maps dist/main-worker.js` | Background and scheduled jobs |

For the last two, write `-d --restart unless-stopped --stop-timeout 30 --log-opt max-size=100m --log-opt max-file=14 --name shop-api` (or `shop-worker`) instead of `--rm`. Without the two log options, the logs grow until the disk is full.

- **Volumes:** files, backups and keys are in these two, and must survive a new version. So every container needs both.
- **Network:** with `--network host`, MySQL, Redis and nginx are at `127.0.0.1`, as without Docker, and the same settings work. In a network of its own, the API needs `HOST=0.0.0.0`, MySQL and Redis need certificates, and `TRUST_PROXY` must be the address that nginx has there. Check the `ip` in the log: if it isn't the visitor's, all visitors count as one and get `RATE_LIMITED` together.

Nothing here tries a new version first or goes back by itself, as `release.sh` does. So keep the image of the previous version.
