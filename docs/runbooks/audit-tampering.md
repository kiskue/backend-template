# The audit trail was changed

`npm run audit:verify` says that the history is not as it was written. Every hour, the new entries are sealed with a signature that includes the one before it. So a changed, added or removed entry shows, unless somebody also has the key.

**Don't repair anything.** What you see now is evidence.

## First rule out harmless reasons

| Message | It may only be |
|---|---|
| `its key "k1" is not in DATA_ENCRYPTION_KEYS` | An old key was removed from the settings. Add it again behind the others |
| `They have waited since ...` | The worker isn't running, so nothing is sealed. Look at `pm2 status` |

Everything else needs an explanation.

## Then

1. Save the database as it is: `node dist/cli/db-backup.js`. Copy that file and the logs of the server to a place that the server can't reach.
2. Find out when it was still right. The log has a line `Audit digest <number> <signature>` for every hour. Compare them with the table:

   ```sql
   SELECT id, fromSeq, toSeq, lastAt, signature FROM app_audit.audit_digests ORDER BY id DESC LIMIT 50;
   ```

   When the log has newer numbers than the table, the newest part was removed.
3. See what changed. Load the last backup from before that time with `node dist/cli/db-restore.js --keep --file ...`, and compare the entries that the message names:

   ```sql
   SELECT * FROM app_restore.audit_logs WHERE seq BETWEEN 2001 AND 4000;
   SELECT * FROM app_audit.audit_logs WHERE seq BETWEEN 2001 AND 4000;
   ```

4. Ask who could do it. The database login that the app works with may only add and read, so neither a mistake in the app nor stolen `DB_PASSWORD` is enough. It was somebody with the password of the MySQL administrator, `DB_MIGRATOR_PASSWORD` or `DB_MAINTENANCE_PASSWORD`. The last two are in `shared/.env`, so it can also be anyone who got into the server.
5. Replace those secrets, see [a key or password leaked](leaked-key.md).
6. Tell whoever is responsible for information security. For ISO 27001 this is an incident (A 5.24 to 5.28).

After that the check keeps reporting the same place. Write down the number of that digest with your report, so the next person knows about it.
