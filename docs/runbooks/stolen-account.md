# An account was stolen

You got one of these emails, or somebody tells you that they did not do something:

| Email | What it means |
|---|---|
| A login token was used twice | Two devices had the same login. One may be a thief. That session is already closed on both |
| Many wrong passwords for one account | Somebody tries to guess one person's password. The account is already protected by a limit |
| Many logins fail | Somebody tries many accounts, often with passwords that leaked from another website |
| One account tries many things that it may not do | Someone looks around with an account. It can also be a mistake in your app |
| Somebody became an administrator | Fine if you did it. Otherwise act now |
| Someone sent a file with a virus | The file was refused. The sender may not know that their PC has a virus |

"Many logins fail" needs nothing for a single account. If it goes on for hours, block the addresses from the email in nginx or at your host.

## Stop it

1. **Disable the account**: `PATCH /users/:id` with `{ "disabled": true }`. That signs the person out on all devices at once. The email has the ID of the account.
2. **Is it an admin, and you have no other one?** On the server, this signs the account out everywhere, turns off its two-step sign-in, and prints a link to choose a new password:

   ```bash
   cd /srv/shop/current && node dist/cli/admin.js --email you@company.com
   ```

## Find out what happened

Search the history with the ID of the account: `GET /audit-logs?actorId=ID&from=2026-12-16`, or download it for Excel with `/audit-logs/export`. Look for:

- `login.success` from an address or device that the person doesn't know. That is when it began.
- `create` in `user_roles`: did the thief give access to another account? Disable that one too.
- `viewed`, `audit.exported` and `personal-data.exported`: which personal data was seen?
- `update` and `delete`: the old values are in `changes`. Personal data is masked there. To get deleted data back, see [restoring](restore-backup.md#only-some-data-is-wrong-or-gone).
- `create` in `refunds`: call the payment provider, because it may still be possible to stop one.

Write down what you find with the times. Evidence that you may need in court should come from the export, not from screenshots.

## Give it back

1. Make sure that it is really them: call a number that you already know.
2. If the thief could also read their email, they first need a new password there. The next step sends a link to that mailbox.
3. Enable the account: `PATCH /users/:id` with `{ "disabled": false }`. The old password doesn't work any more, and they get a link to choose a new one.
4. If their phone is gone, turn off two-step sign-in with `DELETE /users/:id/mfa`, so that they can set it up again.

## When personal data was seen

Decide the same day, together with whoever is responsible for privacy in your company. Many laws give you only **72 hours** after you found out to tell the authority, and sometimes the people too. In the Philippines that is the National Privacy Commission, and in the EU your data protection authority.

They will ask which data, of how many people, since when, and what you did about it. `personal-data.csv` from `npm run iso:evidence` lists every column with personal data.
