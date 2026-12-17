# ISO/IEC 27001:2022: what the template covers

ISO 27001 certifies your company, not your code. This template does the technical part and gives you evidence for it. [What your company must do](responsibilities.md) lists the rest.

Numbers are those of Annex A. Tests carry them in their names, such as `[ISO 8.5]`, and `npm run iso:evidence` sorts the results by them.

| Control | How the template does it | Evidence |
|---|---|---|
| **5.14** Information transfer | Everything leaves the server encrypted. Pushes pass through Expo, Google and Apple, so they only say that something happened. Names and amounts are only in the app | `tests.md`, `settings.md` |
| **5.15** Access control, **8.3** Information access restriction | An endpoint without an access rule doesn't compile. People only see their own records, unless a permission says otherwise. Other people's records answer "not found" | `tests.md`, `access-review.csv` |
| **5.16** Identity management | One account per person and email address. Invitations, or open sign-up with a checked address | `tests.md` |
| **5.17** Authentication information | Passwords of at least 15 characters, compared with leaked ones and stored with argon2id. Links to choose one work once | `tests.md`, `settings.md` |
| **5.18** Access rights | Roles and permissions, changed in the app and recorded. `npm run access:review` lists who may do what, and who may no longer need it | `access-review.csv` |
| **5.19** to **5.23** Suppliers and cloud services | Each outside service is optional and has one file. An outbound call can only reach the server it was made for | Your list of suppliers |
| **5.21** ICT supply chain, **8.8** Technical vulnerabilities | Exact versions, no install scripts, new packages wait 7 days. Every pull request checks known vulnerabilities and signatures, and a serious one in what runs on a server [stops the release](../runbooks/vulnerable-package.md). Weekly updates | `parts-list.json`, `vulnerabilities.json` |
| **5.24** to **5.28** Incidents and evidence | Alerts by email, [what to do for each](../runbooks/alerts.md), an export of the history | Alert emails, `audit-trail.json` |
| **5.30** ICT readiness for business continuity | One command brings a lost server back from a backup | `jobs.csv`, your own exercise |
| **5.33** Protection of records | The history lives in its own database, where the app can add and read but not change. Signatures show every change, and old entries leave only through the retention job | `audit-trail.json` |
| **5.34** Privacy and personal data | Personal columns are marked in the code and masked in logs and history. People can download and erase their data. Photos lose the place where they were taken | `personal-data.csv`, `tests.md` |
| **5.37** Documented operating procedures | [Deploying](../deploy.md) and the runbooks | These files |
| **8.2** Privileged access rights | Sensitive permissions need two-step sign-in and a recent code. Nobody can give away more than they have. An email tells you about every new admin | `access-review.csv`, `tests.md` |
| **8.4** Access to source code, **8.32** Change management | Pull requests with required checks. Changes to the database are files that were reviewed, run once, and recorded with a name | GitHub, the table `schema_migrations` |
| **8.5** Secure authentication | RS256 tokens of 10 minutes. Refresh tokens work once, and a second use ends the session. Two-step sign-in, limits on guessing | `tests.md`, `settings.md` |
| **8.6** Capacity management | Limits on requests, uploads, sockets and connections, so that one person can't use up everything | `tests.md` |
| **8.7** Protection against malware | The type of a file is read from its contents. Images are made new from their pixels. Documents can be checked by ClamAV | `tests.md`, `settings.md` |
| **8.9** Configuration management | All settings are checked at the start. A server refuses to start with development secrets or without encryption | `settings.md`, `tests.md` |
| **8.10** Information deletion | A replaced file is deleted. Expired sessions, history, trash and backups, and messages older than 90 days, are removed every night | `jobs.csv`, `tests.md` |
| **8.11** Data masking, **8.12** Data leakage prevention | Only listed fields are ever sent. Secrets and personal data are hidden in logs and history. Pull requests are searched for secrets | `tests.md` |
| **8.13** Information backup | Encrypted every night and before every release. Loaded and compared every month | `jobs.csv` |
| **8.15** Logging | Every create, update and delete with who, when, where and the old values, saved together with the change or not at all | `audit-trail.json`, `tests.md` |
| **8.16** Monitoring activities | Alerts for attacks, refused access, new admins, failed jobs, missing backups, a full disk, and for MySQL, Redis or the worker being down | Alert emails, `jobs.csv` |
| **8.17** Clock synchronization | All times are UTC. Releases warn when the server's clock is not kept right, and the API compares it with the one of MySQL | Deploy logs, alert emails |
| **8.18** Privileged utility programs | Commands that bypass the app need a login on the server. Making an admin, replacing keys, starting jobs, restoring or testing a backup and changing tables are recorded with the name of the person. Making a backup, printing one as SQL (`db-restore --sql`) and creating logins are not, so keep the server's own login history (`last`) too | `audit-trail.json`, the table `schema_migrations` |
| **8.24** Use of cryptography | argon2id, RS256 with 3072 bits, AES-256-GCM and HMAC-SHA-256. TLS to other servers is required. Every key can be [replaced](../runbooks/leaked-key.md#all-keys-and-secrets) | `personal-data.csv`, `tests.md` |
| **8.25** to **8.29** Secure development and testing | Strict types, lint rules for dangerous code, CodeQL, a [security checklist](security-checklist.md), and tests on a real MySQL and Redis before every release | `tests.md`, GitHub |
| **8.31** Separate environments | Dev, staging and prod each have their own server settings, database and keys. A build for another environment is refused | Deploy logs, `tests.md` |
| **8.33** Test information | Tests make their own data. Nothing copies production data to another environment | `tests.md` |

## Collecting the evidence

```bash
npm run iso:evidence                                                   # on your PC
node dist/cli/iso-evidence.js --skip-tests                             # on production
```

Run both, because who has access can only be seen on production. Test results of every release are kept on GitHub for 90 days. Use them with `--tests test-results.json` instead of running the tests again.

The folder has names and email addresses in it. Give it only to the auditor. On production, copy it from the server and delete it there, because it disappears with an old release.
