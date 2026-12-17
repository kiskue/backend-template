# A database change failed

A release changes the database before it switches to the new version. When that fails, the release stops and the old version keeps running. So you have time.

## Read the message

| The deploy says | Do this |
|---|---|
| `These deletions were not confirmed: ...` | Nothing was changed. Production wants the exact names, see [deleting a table or column](../deploy.md#deleting-a-table-or-column) |
| `statement 3 of 5 failed: ...` | The first two are saved, and the rest isn't. Find the reason below, then start the same deploy again. It continues with statement 3 |
| `Lock wait timeout exceeded` | Another query used the table for more than 15 seconds. Start the deploy again at a quiet time |
| `Data too long`, `Data truncated`, `Out of range`, `Invalid use of NULL value` or `Duplicate entry` | Production has rows that don't fit the change. See [below](#when-rows-dont-fit) |
| `... was changed after it ran here` | Somebody edited an SQL file that had already run. Undo that edit, and make a new change instead |
| `The database "..." belongs to "..."` | The settings point to the database of another project or environment. Correct `DB_HOST`, `DB_NAME`, `APP_NAME` or `APP_ENV` in `shared/.env` |
| `Another migration is still running` | Wait, then start the deploy again |

The old version works with the first part of a change, as long as the change follows the rule **first add, delete one release later**.

## When rows don't fit

Don't edit the file that failed, because it already ran on dev and staging. Put a small file in front of it that repairs the rows. Files that haven't run yet run in the order of their names, so this works everywhere:

1. Make `migrations/<time>_<what-it-does>.sql`, with a time just before the one that failed. For `20261220093000_shorten-names.sql`, use `20261220092959_cut-long-names.sql`:

   ```sql
   UPDATE customers SET name = LEFT(name, 50) WHERE CHAR_LENGTH(name) > 50;
   ```

2. Look at such rows first, and decide with someone who knows them. What an `UPDATE` changes is gone.
3. Release it as usual. On dev and staging it changes nothing that matters. Production runs it, and then continues where it stopped.

`SELECT * FROM app_audit.schema_migrations` shows which files ran, and how far the last one came.

## When the change itself was wrong

Correct the entity, run `npm run db:sync`, and release the new file that it writes.

## Large tables

Adding a column takes a moment, also with millions of rows. Changing the type of a column, or adding an index, can take minutes and needs free disk space as large as the table.

1. On staging, try it with about as many rows as production has.
2. On production, do it when few people are online.

## Bringing back a deleted table or column

Deleted data stays in the `_trash` database for 30 days (`TRASH_RETENTION_DAYS`). The name starts with the time of the deletion.

1. Add the table or column to the code again, run `npm run db:sync`, and release it.
2. Copy the data back as the MySQL administrator:

   ```sql
   SHOW TABLES FROM app_trash;
   -- a table. Name the columns, because their order can be different now
   INSERT INTO app.old_orders (id, createdAt, updatedAt, total)
     SELECT id, createdAt, updatedAt, total FROM app_trash.`20261216_093000_old_orders`;
   -- a column
   UPDATE app.items i JOIN app_trash.`20261216_093000_items__nickname` t USING (id) SET i.nickname = t.nickname;
   ```
