# Runbook

Service and variable names only: hosts, IDs and credentials live in the
deployment's environment, never here.

## Services

| Service (compose) | What                                | Health                                                |
| ----------------- | ----------------------------------- | ----------------------------------------------------- |
| `app`             | the `runtime` image (API + PWA)     | `GET /api/health` (readiness), `GET /api/health/live` |
| `db`              | Postgres 17 (`monkitrips` database) | `pg_isready -U monkitrips -d monkitrips`              |

Local and test stacks: `compose.dev.yaml` (`db`, optional `minio` under the
`s3` profile), `compose.test.yaml` (`db`, tmpfs, one project per E2E slot).

## Variables

The full list with comments is `apps/api/.env.example`. Operationally
relevant ones:

| Variable                                                                     | Notes                                                                                       |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `APP_KEY`                                                                    | Secret. Rotating it signs everyone out.                                                     |
| `APP_URL`                                                                    | Public URL of the deployment.                                                               |
| `REGISTRATION_OPEN`                                                          | `true` only while creating the first accounts.                                              |
| `MIGRATE_ON_START`                                                           | `true` with one replica; migrate out of band with several.                                  |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_DATABASE`, `DB_POOL_MAX` | `DB_PASSWORD` is a secret.                                                                  |
| `DRIVE_DISK`, `S3_*`                                                         | `fs` until storage is configured; `s3` requires every `S3_*` value.                         |
| `MAIL_DRIVER`, `MAIL_FROM`, `RESEND_API_KEY`                                 | `log` never sends; `resend` requires the key and the sender.                                |
| `LLM_PROVIDER`, `LLM_*`                                                      | See "LLM" below. `anthropic` requires `LLM_API_KEY` and `LLM_MODEL`.                        |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`                     | Web push. All three or none; the private key is a secret.                                   |
| `SCHEDULER`                                                                  | `on` (default) runs the in-process jobs; `off` on a replica that must not.                  |
| `DATA_PURGE`                                                                 | `report` (default) only logs what is due; `on` deletes it for good. See "Data purge" below. |
| `APP_VERSION`, `GIT_SHA`                                                     | Leave empty: the image carries them.                                                        |
| `SEED_USERS`, `SEED_*`                                                       | Reserved for the first-deploy bootstrap (WP 0.5).                                           |

## Procedures

- **Is it up?** `curl -s <APP_URL>/api/health` shows `status`, `version` and
  `sha`; a 503 means the database is unreachable (see the `app` logs).
- **Boot crash loop:** the logs name the invalid or missing variables
  (`Invalid environment variables`) or the failed migration.
- **Run migrations by hand:** `node ace migration:run --force` in the
  `app` container's working directory.
- **Backups:** dump the `db` service's database daily; test a restore.
- **Enable push:** generate a VAPID pair with `node ace vapid:generate`
  (anywhere the API runs, even a laptop), paste the three variables
  (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` as a `mailto:`
  contact) in the panel, redeploy. `GET /api/v1/config` then reports
  `pushEnabled: true`; each person turns on Notifications in Settings on
  their phone (iPhone: from the installed app) and taps "Send a test".
  From the server: `node ace push:test --user <e-mail>`. Never rotate the
  pair casually: every device has to enable notifications again.
- **Scheduler:** the `app` logs show `scheduler started` with the job list
  on boot and `scheduled job failed` with the job name when one throws;
  `scheduler_runs` keeps one row per job and slot (`done` / `failed`).
- **Data purge:** two daily jobs delete for good what is past its retention:
  `data:purge` (trips deleted 30 days ago, accounts past their grace period,
  old sync bookkeeping, used tokens) and `push:prune` (push subscriptions
  that keep failing). What counts as due: `docs/CONTRACTS.md`, "Data purge".
  - **Off by default.** With `DATA_PURGE=report`, or without the variable,
    nothing is deleted. Each job runs at the first tick of the UTC day (or
    after the first boot of that day) and logs one line with `mode` and
    `counts`: `data due to be purged (nothing was deleted)`.
  - **Read the report.** Find it in the `app` logs with
    `"job":"data:purge"`. `trips`: deleted `trips` past their window and
    the `files` in them. `accounts`: `accounts` that would go, `soloTrips`
    that would go with them and their `files`, `blocked` ones kept because
    they own a trip other people use (they stay until the trip has another
    owner or no other members). `tombstones`: deleted rows per table, `held`
    ones that stay because another row points at them, and `documentFiles`
    to delete from storage. `sync_mutations` and `user_tokens`: `rows`. The
    three file counts add up to what leaves the bucket; rows inside a trip
    or an account that goes are not listed apart. Compare the trips and
    accounts with what you expect before going on:
    `select count(*) from trips where deleted_at is not null and purge_after <= now();`
    and `select count(*) from users where deletion_scheduled_at <= now();`.
  - **Switch it on.** Take a database dump and test restoring it. A dump does
    not hold the documents: back up the bucket too, or accept that purged
    files are gone. Then set `DATA_PURGE=on` and redeploy. Today's run has
    usually already happened in report mode, so the first deletion is at the
    start of the next UTC day. The line then says `data purged` with what
    was deleted; a large backlog takes several days (the limits are in
    `docs/CONTRACTS.md`).
  - **When something fails.** `failed` above zero in the counts means some
    trips, accounts or documents wait, most often because storage did not
    answer (`a document file could not be deleted`); `unfinished` means time
    ran out. The next run goes on with them. `a purge step failed` stops
    only that kind of data and marks the run `failed` in `scheduler_runs`.
  - **What is already claimed.** `purge_started_at` on a trip or an account
    means some of its files may be gone: nobody can open or restore it, and
    it stays so until a run finishes it. To see what waits:
    `select count(*) from trips where purge_started_at is not null;` and the
    same on `users`. Never clear the mark by hand.
  - **Stop it.** Set `DATA_PURGE=report` and redeploy. What was already
    deleted or claimed only comes back from the backup.
- **Load a trip from a file:** dry run first, then import, from your machine
  as your own account, never from a cloud session. With the app running
  locally against your database: `node ace trip:import <file> --user <your e-mail> --dry-run`
  (prints counts and warnings, writes nothing), then the same without
  `--dry-run`. Against production use the app's import (or
  `POST /api/v1/trips/import?dryRun=true`, then `dryRun=false`) signed in as
  yourself; the file is yours, so it never goes through a cloud VM, a prompt
  or a repository. `node ace trip:export <tripId> <file>` writes a backup of
  one trip; `GET /api/v1/me/export` takes every trip of an account.
- **LLM: provider, model and cap variables; cost query.**
  - `LLM_PROVIDER=anthropic` for any Anthropic Messages compatible endpoint.
    `LLM_BASE_URL` is the endpoint's origin without `/v1/messages` (empty =
    Anthropic; for MiniMax, its Anthropic-compatible base URL from the
    provider's docs). `LLM_API_KEY` is a secret. `LLM_MODEL` is the model id
    the endpoint expects; `LLM_VISION_MODEL` (optional) reads photos and
    scanned PDFs ("Scan receipt", "Read this booking" on a scan or photo).
    Empty means vision off: those answer 503 `E_EXTRACTION_UNAVAILABLE`,
    `/config` reports `visionEnabled: false` and the web app hides them; a
    PDF with a text layer still reads through `LLM_MODEL`. `fake` answers 503 in production (no fixtures in the
    image); `openai` is a reserved seam that answers 503.
  - Cap: tokens per account and UTC month from `config/plans.ts` (`free`,
    `pro`; `node ace users:plan <e-mail> pro` moves an account), or
    `LLM_MONTHLY_TOKEN_CAP_OVERRIDE` for every account. Over it the API
    answers 402 `E_LLM_QUOTA_EXCEEDED`; `GET /api/v1/auth/me` reports
    `llmTokensLeft`.
  - Usage and cost: `node ace llm:usage` (this month) or
    `node ace llm:usage --month 2027-01` prints calls, tokens, cap and cost
    per account (ids and masked addresses). In SQL:
    `SELECT user_id, count(*), sum(tokens_in), sum(tokens_out), sum(cost_micros) / 1e6 AS usd FROM llm_usage WHERE created_at >= date_trunc('month', now() at time zone 'utc') GROUP BY user_id ORDER BY 3 DESC;`
    A null `cost_micros` means the model is missing from the price table in
    `config/llm.ts`: add it there. Many `error` rows mean the provider is
    failing (check the key, the base URL and the model id); the logs carry
    the status, never the prompt.

## Inspect sent reminders

The `push:reminders` job records every reminder in `sent_reminders` before
it sends it (one row per account, kind, ref and nominal fire time, the
time before quiet hours), so the table answers "did it go out, and when".
A row whose send reached no device for a transient reason is deleted and
retried the next minute. Rows hold ids only, never titles.

```sql
-- The last reminders sent, newest first.
SELECT sent_at, fire_at, kind, ref_id, trip_id, user_id
FROM sent_reminders ORDER BY sent_at DESC LIMIT 50;

-- Reminders per kind and day this week.
SELECT date_trunc('day', sent_at) AS day, kind, count(*)
FROM sent_reminders WHERE sent_at >= now() - interval '7 days'
GROUP BY 1, 2 ORDER BY 1 DESC, 2;

-- Sent late (more than two minutes after the planned time; a reminder moved
-- by quiet hours shows its move here too).
SELECT kind, ref_id, fire_at, sent_at - fire_at AS delay
FROM sent_reminders WHERE sent_at - fire_at > interval '2 minutes'
ORDER BY sent_at DESC;

-- What one account received (its id from the users table).
SELECT * FROM sent_reminders WHERE user_id = '<user id>' ORDER BY fire_at DESC;
```

- A person's own choices and quiet hours are in `notification_settings`
  (no row = every reminder, no quiet hours); `GET /api/v1/me/reminders/upcoming`
  signed in as them lists what is planned for the next 36 hours.
- The job only runs when push is enabled (VAPID keys set); its runs are in
  `scheduler_runs` (`job = 'push:reminders'`, one row per minute).
- **Stop all reminders:** set `SCHEDULER=off` and redeploy; the scheduler
  stops ticking on every replica (the daily `push:prune` stops too). Due
  reminders older than 15 minutes are skipped when it is turned back on, so
  re-enabling never floods devices.
