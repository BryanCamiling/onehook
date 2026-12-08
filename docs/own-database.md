# Giving OneHook a database of its own

OneHook keeps everything in one Postgres schema (`onehook` by default): links, rows, settings and call history. If that schema sits in a database another app also uses, a heavy day for the other app can slow OneHook down, and the two share one set of connection limits. This moves OneHook to a database where it is the only tenant.

The shared link does not change. Nothing has to be updated in any sender.

## What you need

- A new, empty Postgres database. On Supabase that is a new project. The free plan allows two active projects in an organisation, so you may have to pause one or move to a paid plan first.
- Its connection string. For Vercel use the **Transaction pooler** string (port 6543) from Supabase's Connect dialog.
- Five quiet minutes. While the links are paused, senders get a 503 and most of them try again later.

## Steps

1. **Pause every link.** In the dashboard: Link settings, then Pause this link. Wait until "Waiting to retry" shows 0, so nothing is half-sent.

2. **Copy.** From a checkout of this repository:

   ```bash
   FROM_DATABASE_URL="postgres://...old..." \
   TO_DATABASE_URL="postgres://...new..." \
   node scripts/move-database.js
   ```

   It creates the tables in the new database and copies everything across. The old database is only read. The script prints a count for each table and ends with "Everything in the old database is in the new one."

3. **Point OneHook at the new database.** Set `DATABASE_URL` to the new connection string (on Vercel: Project Settings, Environment Variables, then redeploy). `ADMIN_PASSWORD` and `CRON_SECRET` stay as they are. Nobody is signed out: the key that signs dashboard sessions moves with the data.

4. **Move the once-a-minute tick** (Vercel + Supabase only). Run `supabase/schedule.sql` in the new project. In the old project run `select cron.unschedule('onehook-tick');`.

5. **Resume every link** and press Send test call on one of them.

6. **Check.** Run the script once more with `--check`. It counts both sides and copies nothing.

## If something looks wrong

Set `DATABASE_URL` back to the old string and redeploy. The old database was never changed, so OneHook is exactly where it was before step 1. Resume the links.

Keep the old schema for a week, then drop it: `drop schema onehook cascade;` in the old database.

## Running the copy twice

The copy is safe to repeat. Rows that are already in the new database are left alone, so a second run only brings over what arrived since the first. If you would rather not pause the links, run the copy, switch `DATABASE_URL`, then run the copy again to pick up the calls that landed in between. A delivery that was still on its way during the first copy may then be sent twice. Companies can ignore the repeat using `X-OneHook-Event-Id`.
