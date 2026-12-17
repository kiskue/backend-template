# Data is lost, or the server is

Every server saves an encrypted copy of the whole database at 01:30, and one more before each release. They are in `shared/storage/backups` and are kept for 14 days (`BACKUP_KEEP_DAYS`). On the first day of each month the newest one is loaded next to the real database and compared, table by table. Tables and columns that a release deleted are not in them: those are only in `<DB_NAME>_trash` on the server itself.

So you can lose **at most one day of data**. If that is too much for your project, also turn on the binary log of MySQL and copy it to another place, or use a database service with point-in-time recovery.

**You need two things to use a copy:** the file, and the key from `DATA_ENCRYPTION_KEYS` that was in use that day. Keep both outside the server, and not together. [Deploying](../deploy.md#backups) explains how to copy the files every day.

Run the commands in `/srv/shop/current`.

## Only some data is wrong or gone

1. Load the copy next to the real database. Nothing changes in the real one:

   ```bash
   ls storage/backups
   node dist/cli/db-restore.js --keep --file storage/backups/shop-production-20261216T013000Z.sql.gz.enc
   ```

2. Look at it as the MySQL administrator. It is called `<DB_NAME>_restore`:

   ```sql
   SELECT * FROM app_restore.products WHERE id = '...';
   ```

3. Enter the old values again in your app, if you can. Then the audit trail shows who did it and when. For many rows use SQL, and write down what you ran:

   ```sql
   INSERT INTO app.products (id, name, price) SELECT id, name, price FROM app_restore.products WHERE id IN ('...', '...');
   ```

4. Delete the copy when you are done: `DROP DATABASE app_restore;`

A table or column that a release deleted is not lost either. It stays in `<DB_NAME>_trash` for 30 days, see [database changes](database-change.md#bringing-back-a-deleted-table-or-column).

## The server is gone

1. Set up a new server with steps 1 to 4 of [deploying](../deploy.md#setting-up-a-server). Use the **same `DATA_ENCRYPTION_KEYS`** as before. All other secrets can be new.
2. Copy the newest backup to it, and the uploaded files to `/srv/shop/shared/storage/files`.
3. Create the database with the data of the backup:

   ```bash
   bash /srv/shop/incoming/first-time.sh /srv/shop ~/shop-production-20261216T013000Z.sql.gz.enc
   ```

4. Run the failed deploy again, and point the domain to the new server.

With a new `APP_SECRET`, everyone signs in again and makes new recovery codes.

## The whole database must go back

Only when most of it is wrong, because everything since the copy is lost.

1. Stop the app, so that nothing new is added: `pm2 stop all`
2. Save how it is now, and keep that file. It is the only place with the history since the copy: `node dist/cli/db-backup.js`
3. As the MySQL administrator, delete both databases. The restore refuses to write over anything that is there:

   ```sql
   DROP DATABASE app; DROP DATABASE app_audit;
   ```

4. Create them again, then load the copy:

   ```bash
   read -rsp 'MySQL administrator password: ' DB_ADMIN_PASSWORD && export DB_ADMIN_PASSWORD
   DB_ADMIN_USER=root node dist/cli/db-create.js; unset DB_ADMIN_PASSWORD
   node dist/cli/db-restore.js --live --file storage/backups/shop-production-20261216T013000Z.sql.gz.enc
   node dist/cli/db-migrate.js
   pm2 start all
   ```

## Afterwards

- **Payments:** compare the list in your payment provider's dashboard with your orders, from the time of the copy until now. The database doesn't know about these any more. Tell those customers, and enter their orders again or give the money back.
- **Emails:** jobs that were waiting at the time of the copy run again, so some people can get an email twice.
- **Files** that were replaced or deleted after the copy are missing now. Bring them back from your copy of `shared/storage/files`. Files that were uploaded after it are removed the next night, because no record uses them. If there are many, the job stops and sends an email instead, so that you can look first.
- Write down what was lost, for how long, and how it went.

## A copy that can't be opened

| Message | Reason |
|---|---|
| `... is damaged or incomplete` | The file was changed or not copied completely. Compare its size with the one on the server, or take the one from the day before. If all of them say this, the key has the right name but the wrong value, for example because it is the one of another server |
| `... needs the encryption key "k1"` | `DATA_ENCRYPTION_KEYS` doesn't have the key of that day. Add it behind the others |
| `... is not a backup` | It is another file |
