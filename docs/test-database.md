# The shared test database

[← Back to the README](../README.md)

Contributors run the backend against one shared **test** database, so they need no database and
no credentials of their own. This page explains what it is, what keeps it safe and small, and the
two jobs that look after it.

## Using it

Put `USE_TEST_DATABASE=true` in `.env` and leave out `DATABASE_URL` (see the
[README](../README.md#3-the-database-nothing-to-do)). The server logs
`"database":"test (shared and PUBLIC: …)","logs":"console only"` at startup.

| Rule                                  | Why                                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Fake data only**                    | The connection string is in this public repository ([`src/db/test_db.config.ts`](../src/db/test_db.config.ts)): anyone can read the data |
| **Data older than 7 days is deleted** | Every night at 00:00 IST ([cleanup](#nightly-cleanup))                                                                                   |
| **Logs are never saved in it**        | It's public, and saving every 2 s would keep it awake. Logs are in your terminal only; the admin API's `/admin/logs` stays empty         |
| **You can't run migrations on it**    | Its role can't change the schema. New migrations reach it after the merge ([migrations](#migrations))                                    |
| **Don't rely on its data in tests**   | Tests use in-memory repositories and need no database                                                                                    |

To work on migrations, or when the shared database is unavailable, use your own PostgreSQL
instead: [README → Use your own PostgreSQL](../README.md#use-your-own-postgresql-instead-optional).

## What keeps it safe

- **Its own Neon project**, separate from production. On Neon's free plan, storage (0.5 GB) and
  compute hours are limits per project, so whatever happens to the test database can't suspend
  production.
- **A restricted role, `user_dev`:** it can `SELECT`, `INSERT`, `UPDATE` and `DELETE` rows, and
  nothing else. It can't `TRUNCATE`, can't `DROP` or `ALTER` tables (it owns none), and can't
  create tables, temporary tables or schemas, which also stops anyone filling the storage. It
  can hold at most 10 connections, and its statements stop after 30 s.
- **A small footprint per computer:** at most 3 connections, closed after 10 s idle, so Neon can
  scale the compute to zero soon after everyone stops.
- **Accepted risk:** anyone with the repository can read, change or delete the test data. That's
  why it holds fake data only, and why the cleanup keeps it small.

The project and the role are set up once by a maintainer: issue
[#48](https://github.com/Quick-Chess/QuickChess_Backend/issues/48) has every step and SQL statement.

## Nightly cleanup

[`.github/workflows/test-db-cleanup.yml`](../.github/workflows/test-db-cleanup.yml) runs
`npm run db:cleanup-test` every day at **00:00 IST** (`cron: '30 18 * * *'`, UTC).

**What it deletes**, in one transaction (all or nothing), with the cutoff taken from the
database's clock:

| Table      | Deleted when                                                                                                                                                                                       | Notes                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `games`    | ended more than 7 days ago                                                                                                                                                                         | Their `moves` go with them                                                                       |
| `users`    | created more than 7 days ago (the end-to-end suite's test accounts too: it signs them up again on its next run, #117; admins too: the server creates the default admin again when it starts, #133) | Their sign-ins and sessions go with them. Their newer games stay, with that player set to `null` |
| `sessions` | already expired                                                                                                                                                                                    | better-auth deletes one only when it is read again (#137)                                        |
| `logs`     | older than 7 days                                                                                                                                                                                  | Normally none: logs aren't saved in the test database                                            |

**Why it can't touch production:** the script ([`src/scripts/db-cleanup-test.ts`](../src/scripts/db-cleanup-test.ts),
logic in [`src/db/test-db-cleanup.ts`](../src/db/test-db-cleanup.ts)) needs no `.env`. It
connects only with the committed test URL, never `DATABASE_URL`, and refuses to delete anything
unless the connected role is `user_dev`. A unit test checks that the cleanup code never imports
the server settings or reads environment variables. The workflow needs no secret and doesn't run
on forks.

**Run it yourself:**

```bash
npm run db:cleanup-test -- --dry-run   # counts what would be deleted: same deletes, rolled back
npm run db:cleanup-test                # deletes
```

Or on GitHub: **Actions → Test database cleanup → Run workflow** (tick _dry run_ to only count).

**If the nightly run shows `startup_failure`:** GitHub runs the schedule as the last person who
changed its `cron` line, and fails to start it when that account can't run it. Rewrite the line
with the same schedule in a pull request; the schedule then runs as whoever merges it (#114).
Each run logs one line with the cutoff and the rows deleted per table.

**Good to know:**

- GitHub may start scheduled runs some minutes late. That's harmless: the cutoff is relative to
  the time of the run.
- GitHub **pauses scheduled workflows after 60 days without activity** in the repository. If
  that happens, re-enable it on the workflow's page under Actions.
- A failed run shows red in Actions, and GitHub emails the people who last changed the workflow's
  schedule.

## Migrations

`user_dev` can't change the schema, so contributors never migrate the test database.
[`.github/workflows/test-db-migrate.yml`](../.github/workflows/test-db-migrate.yml) does it
instead: on every push to `main` that changes `drizzle/` (that is, when a pull request with a
migration is merged), and on demand (**Actions → Test database migrations → Run workflow**).

- It runs `drizzle-kit migrate` with the database **owner's** connection string, from the secret
  `TEST_DATABASE_OWNER_URL` in the GitHub environment **`test-database`** (Settings →
  Environments), which only `main` may use. Pull requests and forks never see it. The secret is
  never committed.
- drizzle-kit applies only the migrations that aren't applied yet. A failed run leaves the
  database at the last migration that succeeded; fix it, then re-run the workflow.
- New tables are readable and writable by `user_dev` automatically (default privileges, set up in
  issue #48).
- Between the merge and the end of the run (about a minute), a contributor on the newest `main`
  may see `permission denied` or a missing column. Wait for the run, or check it in Actions.

**If the secret is missing**, the run fails at once with "Add TEST_DATABASE_OWNER_URL …".
Setting it up is step 9 of issue #48.

## Limits and what happens when one is reached

Neon's free-plan limits, as of writing ([neon.com/pricing](https://neon.com/pricing)):

| Limit (per project)       | When it's reached                                                                | What keeps it away                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **0.5 GB storage**        | Writes to the test database fail (sign-up, saving games). Production: unaffected | Nightly cleanup; no logs saved; no `CREATE` for `user_dev`. Today it uses a few MB                             |
| **Monthly compute hours** | The test compute is suspended until next month. Production: unaffected           | Compute capped at 0.25 CU, scale to zero, small pools, `statement_timeout`. Meanwhile: use your own PostgreSQL |
| **Connections**           | New connections are refused                                                      | `user_dev` limited to 10, plus Neon's pooler; 3 per computer                                                   |
