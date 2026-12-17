# You got an alert

The server sends these to `ALERT_EMAIL`. Each one says how long the same alert is not repeated, mostly 15 minutes. When a second one arrives after that, the problem is still there. When none arrives, check that it is really solved.

## Something stopped

| Email | First look at | Until then |
|---|---|---|
| MySQL is not reachable | `sudo systemctl status mysql`, and whether the disk is full | Nothing works. Every request answers `503` |
| Redis is not reachable | `sudo systemctl status redis-server` | Signed-in people can go on. Signing in, new payments, emails, jobs and live updates wait until it is back |
| The worker is not running | `pm2 status`, then `pm2 logs` | No emails and no scheduled jobs. Waiting jobs run once it is back |
| This server has less than 5 GB of free disk space | `df -h`, then `du -sh /srv/shop/shared/storage/* ~/.pm2/logs` and the folder of MySQL | Below 2 GB, uploads answer `503`, so that MySQL can still write. When the disk is full, MySQL stops |
| This server and MySQL show different times | `timedatectl` on both servers, then `sudo timedatectl set-ntp true` | Codes from authenticator apps can fail, and times in the history are wrong |

## A job or a backup

| Email | Do this |
|---|---|
| The job "..." failed | The email has the reason. It was already tried several times, so it needs a change. Afterwards `node dist/cli/jobs.js --retry all` |
| The database was not backed up for more than a day | Run `node dist/cli/db-backup.js` and read what it says. See [restoring](restore-backup.md) |
| The database is too large to test its backup by itself, or there is not enough free disk space for it | Copy the newest backup to another server and run `node dist/cli/db-restore.js --file ...` there |
| This server has no backup to test | With several servers, another one may have made them all. Run `node dist/cli/db-restore.js` there |

## Security

See [an account was stolen](stolen-account.md) for: a login token was used twice, many wrong passwords for one account, many logins fail, one account tries many things that it may not do, somebody became an administrator, someone sent a file with a virus.

## Pushes

| Email | Do this |
|---|---|
| Pushes to phones are refused | Look the reason up in [the mobile app](../mobile-app.md#when-no-push-arrives). Until then messages are only in the app's inbox. This one comes once a day for each reason |

## Money and webhooks

| Email | Do this |
|---|---|
| Money arrived that does not pay for anything, some payments still wait for a refund | See [payments](../payments.md#money-that-does-not-pay-for-anything) |
| Some payments can not be finished | See [payments](../payments.md#payments-that-can-not-be-finished) |
| A refund failed, it is not known whether a refund was sent, or some refunds are not finished after 3 days | See [payments](../payments.md#refunds-that-take-long). Don't send a refund again before you looked |
| Webhooks from "..." are refused | See [webhooks fail](failed-webhooks.md) |
| Documents can not be turned into slides | See [slides](../slides.md#when-it-does-not-work) |

## No email at all?

Alerts need a working `SMTP_HOST`. Every alert is also in the log, so let a second system watch `https://api.example.com/health/ready` from outside, for example a free uptime service. It answers `503` when MySQL is down, and nothing at all when the whole server is.
