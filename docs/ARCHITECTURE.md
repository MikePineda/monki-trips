# Architecture

monki trips is one deployable: an AdonisJS 7 API that also serves the
Angular 22 PWA, backed by Postgres 17. This page describes what exists today
(Phase 0 scaffold) and the shape the next packages fill in.

## Runtime

```
browser (installed PWA, service worker)
   │  same origin: /api/** -> API, everything else -> static files or index.html
   ▼
node (apps/api/build) ── Postgres 17
   └─ public/ = the Angular build (copied in by the Dockerfile and scripts/e2e.sh)
```

- **One image, one process.** `Dockerfile` builds shared -> web -> api, copies
  the web build into `apps/api/build/public` and runs `docker/entrypoint.mjs`
  (migrate when `MIGRATE_ON_START`, then the server in-process).
- **Stateless container.** Cookie sessions, files in S3-compatible storage
  (later; `DRIVE_DISK=fs` until then), logs to stdout, no volume.
- **Same origin, no CORS.** `ng serve` proxies `/api` to `:3333` in
  development (`apps/web/proxy.conf.json`).
- **Static files** go through `@adonisjs/static` with the cache policy in
  `app/services/static_cache_policy.ts`; every other GET outside `/api`
  falls back to `index.html` (`SpaController`).

## API (`apps/api`)

| Area       | Where                                             | Notes                                                                 |
| ---------- | ------------------------------------------------- | --------------------------------------------------------------------- |
| Env        | `start/env_schema.ts`, `start/env.ts`             | Validated at boot; driver-dependent variables (S3, Resend, LLM).      |
| Routes     | `start/routes.ts`                                 | Named routes = the Tuyau contract; `.adonisjs/` is committed.         |
| Probes     | `app/controllers/health_checks_controller.ts`     | Readiness pings the DB (`DatabasePing`), liveness touches nothing.    |
| Build info | `app/services/build_info.ts`                      | `APP_VERSION`/`GIT_SHA`, else `.app-version`/`.git-sha` in the image. |
| i18n       | `config/i18n.ts`, `resources/lang/{en,es}`        | Locale from Accept-Language, fallback `APP_DEFAULT_LOCALE` (en).      |
| Errors     | `app/exceptions/handler.ts`                       | `{ message, code }`, message translated from `errors.<code>`.         |
| Sync       | `database/migrations/0000_sync_infrastructure.ts` | `sync_stamp()` trigger function + `sync_change_seq`.                  |
| Domain     | `app/domain/` (empty today)                       | Pure; ESLint forbids I/O imports there.                               |

Tests: `tests/unit` (no database) and `tests/functional` (migrated test
database, global transaction per test), run by `bin/test.ts`.

## Web (`apps/web/src/app`)

| Folder      | What                                                                    |
| ----------- | ----------------------------------------------------------------------- |
| `domain/`   | Pure TypeScript (no Angular, no RxJS); may import `@monkitrips/shared`. |
| `core/`     | App-wide services: `i18n/` (language pick, Transloco), `api/` (Tuyau).  |
| `layouts/`  | Frames. `shell/` owns the `shell` Transloco scope.                      |
| `features/` | Routed pages: `trips/` (empty state), `styleguide/` (tokens).           |

`architecture.spec.ts` enforces the layer rules, "no hex outside
`src/styles.css` and the manifest" and "no Google Fonts".

## Shared (`packages/shared`)

Wire types (health report, API prefix, locales) and pure domain helpers
(`domain/currency_exponent.ts`). Compiled to `dist/`; the API and the web
import the same code so offline calculations match the server.

## Sync model (contract for the next packages)

Syncable tables get `change_xid xid8`, `change_seq bigint`, `updated_at` and
a `BEFORE INSERT OR UPDATE` trigger with `sync_stamp()`. Pull pages by
`(change_xid, change_seq)` below the snapshot's xmin so concurrent
transactions are never skipped. Writes to trip content go through one push
endpoint with per-field last-write-wins.

On the device, `SyncStarter` (startup bundle) loads `SyncService`, the outbox
and their mappers as a lazy chunk once somebody is signed in; a cached session
counts, offline too. With no session nothing is pulled or pushed: the outbox
keeps its entries for the same account's next sign-in. A 401 from sync ends the
session and asks to sign in, like any other call; a 5xx or no answer never does.
A push that got no answer wakes on its own when the backoff ends, and a pull
whose cursor moved meanwhile drops its page and asks again. A sync whose pull
fails (except with a 401) still tries to push: if that gets no answer either,
the change goes back as it was, with no attempt counted and no backoff, so the
next sync sends it at once. When the app maps a new entity the pull goes on
from its cursor, the only thing that brings deletions, and then reads every
row from scratch once (`sync.reread`). An accepted deletion takes the older
changes of the row and of its legs and seats out of the outbox, refused or
still waiting. Tabs share one outbox: an entry being sent, by any tab, holds
the other changes of its row and those that name it, so a deletion never
overtakes the creation of its row. When the sending tab is killed, any tab takes
the entry back 60 seconds after it left and sends it again with the same
mutation id, which the server applies once; an answer that reaches the first tab
after that settles nothing. The outbox keeps the order things were done in even
when the device's clock goes back: a new entry is always stamped after the
newest one waiting. `architecture.spec`
keeps the sync loop, the outbox, Dexie and uuid out of the startup bundle.
