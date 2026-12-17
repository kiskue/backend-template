# ISO/IEC 27001:2022: what your company must do

The template can't do these for you. Whoever prepares the certification needs them.

## Once, before the first audit

- **Scope and risks** (clauses 4 and 6): what is certified, what can go wrong, and what you do about it. The [control map](control-map.md) helps with the Statement of Applicability.
- **Policies** (5.1), and a person who is responsible for information security (5.2).
- **Rules for people** (6.1 to 6.8): checks before hiring, confidentiality agreements, training, working from home, and how to report a problem.
- **Offices and devices** (7.1 to 7.14, 8.1): locks, screens, encrypted laptops.
- **Suppliers** (5.19 to 5.23): a list with a contract for each. Think of your host, GitHub, the email service, the payment provider, S3 and Doc Render, and for a mobile app of Expo, Google and Apple.
- **Laws and contracts** (5.31): which apply, and how long you must keep which data. Then set `AUDIT_RETENTION_DAYS` and `BACKUP_KEEP_DAYS`.
- **Servers** (8.20 to 8.22): a firewall that only opens ports 22, 80 and 443, SSH only with keys, automatic security updates of the operating system.
- **Logs** (8.15): send the logs of PM2 to another server and keep them as long as the history. The signatures in them prove that the newest part of the history was not removed.

## Regularly

| When | What | Control |
|---|---|---|
| Every alert | Look at it the same day, and write down what it was | 5.25, 8.16 |
| Every week | Merge the updates that Dependabot suggests | 8.8 |
| Every month | Check in `jobs.csv` that the test of the backup worked | 8.13 |
| Every three months | `node dist/cli/access-review.js` on production. Copy the file and delete it there. Ask for each person whether they still need it, take away what they don't, and keep the file with your notes | 5.18, 8.2 |
| Every three months | `node dist/cli/audit-verify.js` on production | 5.33 |
| Every year | Restore a backup on an empty server, and write down how long it took | 5.30, 8.13 |
| Every year | [Replace the keys and passwords](../runbooks/leaked-key.md#once-a-year-without-a-leak) | 8.24 |
| Every year | Internal audit, management review, and a security test by someone else | Clauses 9.2 and 9.3, 5.35, 8.29 |

## When it happens

| When | What | Control |
|---|---|---|
| Someone joins | Invite them in the app, with only the roles they need | 5.16, 5.18 |
| Someone changes jobs | Change their roles the same day | 5.18 |
| Someone leaves | Disable their account, remove them from GitHub and the servers, and [replace the secrets they knew](../runbooks/leaked-key.md) | 5.11, 6.5 |
| Someone asks for their data, or wants it erased | Make sure it is them. Then `GET /users/:id/data` or `DELETE /users/:id`, or they do it themselves in the app | 5.34 |
| An incident | Follow the runbook, write a report, and change what would have prevented it | 5.26, 5.27 |
| A new supplier gets personal data | Add it to the list, with a contract about the data | 5.20, 5.34 |
