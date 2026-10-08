# Database bootstrap contract

## What the repository owns

The migration runner (`packages/database/src/migrations.ts`, invoked via
`npm run migrate --workspace=worker`) owns the application schema:

- `001_base.sql` — base schema (`app` schema; `app.organizations`,
  `app.users`, `app.projects`, `app.organization_memberships`;
  `app.sync_user_from_auth()`). Installs the FK and trigger to
  `auth.users` only when `auth.users` exists.
- `002_tasks.sql` through `012_outreach_draft_idempotency.sql` — the
  application migrations.

All 12 migrations are tracked in `app.schema_migrations` with a SHA-256
checksum per file.

## What the repository does NOT own

The migration runner does **not** touch:

- `auth.schema_migrations` — Supabase GoTrue's internal migration ledger
- `public.schema_migrations` — the GoTrue base schema ledger
- Any Supabase-managed schema (`auth`, `public`, `storage`, `realtime`,
  `extensions`, `vault`, `graphql`, `pgbouncer`)
- Any `auth.*` rows (GoTrue owns these; the app mirrors a subset via the
  `app.sync_user_from_auth` trigger)
- Cluster-level roles (`app_user`, `dispatcher_role` are created by
  `003_roles.sql`)

## Required database engine

- PostgreSQL 16
- The `pgvector` extension (installed via `CREATE EXTENSION IF NOT EXISTS
  vector` inside `011_product_knowledge.sql`)
- The `pgvector/pgvector:pg16` Docker image is the reference image

## Commands

From `apps/worker` (or repo root with `--workspace=worker`):

- Apply pending migrations:
or
- Dry-run (read-only; no ledger writes, no schema changes):

Requires `DATABASE_URL_SUPERUSER` in the environment.

## Migration lock

Migrations are executed inside a single transaction that acquires
`pg_advisory_xact_lock(<stable 60-bit id>)`. Two concurrent runners
serialize on this lock; the second runner observes the updated ledger and
skips every migration.

## Fresh-install behaviour

- On a **bare** `pgvector/pgvector:pg16` database: `001_base.sql` creates
the four base tables and the trigger function but does not install the
`auth.users` FK/trigger (there is no `auth` schema). `002` through `012`
apply normally. The final state is a valid application schema without
Supabase auth integration.
- On a **Supabase-provisioned** database: `001_base.sql` also installs the
`auth.users` FK and the `app.sync_user_from_auth` trigger. Rows created
by GoTrue in `auth.users` are mirrored into `app.users` automatically.

## Existing-schema adoption

If the database already has the application schema but no
`app.schema_migrations`, the runner classifies each migration's current
state as one of `NOT_APPLIED`, `FULLY_APPLIED`, or `PARTIAL_OR_DRIFTED`.
Fully applied migrations are recorded without re-executing their SQL.
Partially applied or semantically drifted migrations cause the runner to
fail closed and roll back the whole transaction — no auto-repair, no false
ledger entries.

## Production deployment order

1. Provision the supported database engine (`pgvector/pgvector:pg16`).
2. Provision Supabase (creates the `auth` and `public` schemas).
3. Run the migration job once per deployment: `npm run migrate
 --workspace=worker`.
4. Verify `app.schema_migrations` contains 12 rows.
5. Roll out `apps/web` and `apps/worker`.

Do not run migrations inside individual web or worker container startup —
they must run once per deployment as a distinct job.
