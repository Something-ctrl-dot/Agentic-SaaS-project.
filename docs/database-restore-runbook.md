# Database restore runbook (V2-H.4.4)

Operator-facing procedure for restoring a repository-owned logical backup
into a **disposable** database. This document is the human half of the
`restore` CLI built in V2-H.4.4. It is NOT a production one-click tool.

## 1. Purpose

- Restore an encrypted V2-H.4.3 backup into an isolated target database.
- Validate schema, roles, RLS, extension prerequisites, and migration
  ledger before the database is considered usable.
- Keep application startup firmly gated on validation passing.

## 2. When to use

- Recovering a disposable environment from an encrypted backup.
- Rehearsing disaster recovery (drill).
- Verifying that a recent backup can be restored end-to-end.

Not for: production live restore (that workflow requires an approved
change ticket and will be covered by a future phase).

## 3. Preconditions

- Access to the encrypted backup artifact (`.dump.enc` + `.manifest.json`).
- `BACKUP_ENCRYPTION_KEY` matching the one that produced the backup.
- A **disposable** PostgreSQL 16 target already provisioned (this tool
  does not `CREATE DATABASE`). The `vector` extension is installed by the
  tool if the manifest declares `pgvector_required: true`.
- No workers, dispatcher, or Temporal activity targeting the target DB.

## 4. Incident / change freeze

Restoring into any target that also serves live traffic is forbidden.
Declare a freeze before restoring anywhere shared.

## 5. Required access

- Read on `RESTORE_ARTIFACT_DIR`.
- `BACKUP_ENCRYPTION_KEY` in the operator's environment only.
- A disposable Postgres role that can drop/recreate `app` objects.

## 6. Backup selection

Either:
- let the CLI pick the newest valid manifest in `RESTORE_ARTIFACT_DIR`, or
- pass `RESTORE_ARTIFACT_ID=bkp-…` explicitly.

Run `npm run backup:health` first to confirm the chosen backup verifies.

## 7. Backup validation

The CLI performs pre-flight automatically:

1. manifest read + shape check
2. encrypted artifact filename match
3. file size match
4. SHA-256 of encrypted artifact
5. decryption of the artifact in memory
6. SHA-256 of decrypted plaintext vs manifest

Any failure aborts the restore.

## 8. Destination preparation

The operator MUST:

- Provision the disposable DB.
- Confirm the target name matches the pattern
  `^(test|disposable|restore|scratch|tmp)[A-Za-z0-9_]*$`.
- Confirm the target host does NOT contain `prod`, `production`, `shared`,
  `staging`, or `live`.
- Ensure the target is empty of any `app` schema, unless
  `RESTORE_ALLOW_NONEMPTY=1` is deliberately set (use only for
  idempotency rehearsals).

The CLI additionally refuses a target whose `host:port:db` matches the
process's own `DATABASE_URL`.

## 9. Stop web / worker / dispatcher

Before restore, ensure:

- `apps/web` is not serving traffic against the target.
- `apps/worker` is stopped.
- Dispatcher and cancellation reconciler are stopped.
- No Temporal workflow is dispatching into this database.

Reason: V2-H.4.4 restores **database** state only. Temporal reconciliation
is out of scope (see §18).

## 10. Restore

    cd apps/worker
    RESTORE_TARGET_ENV=disposable \
    RESTORE_TARGET_URL='postgres://…/test_restore_1' \
    RESTORE_ARTIFACT_DIR=/abs/path/to/backup/dir \
    BACKUP_ENCRYPTION_KEY='…' \
    RESTORE_PG_RESTORE_CONTAINER=<optional> \
    RESTORE_PG_RESTORE_CONTAINER_CONN='<optional>' \
    npx ts-node src/scripts/restore.ts

Add `--json` for a machine-readable report.

## 11. Post-restore validation

The CLI runs, in order:

1. schema — 17 expected tables present (`app.*`, including
   `schema_migrations`)
2. vector extension present
3. required roles present (`app_user`, `dispatcher_role`)
4. RLS enabled on the expected 15 application tables
5. required constraints present
6. all foreign keys enforced (convalidated)
7. ledger rows match repo migrations (count + version + checksum)
8. fixture row counts (only if the caller supplies them)
9. `migrate --dry-run` clean against the restored target

Any failing step → restore_status "failed"; the process exits non-zero.

## 12. Migration dry-run

The runner's `--dry-run` is invoked in-process by the validation step.
Operators can additionally run it manually:

    cd apps/worker
    DATABASE_URL_SUPERUSER='postgres://…/test_restore_1' \
    npx ts-node src/scripts/migrate.ts --dry-run

Expected: `drift: []`, `pending: []`.

## 13. Auth validation

If the backup was produced with `scope.include_auth: true`, the restored
database will contain the `auth` schema alongside `app`. Validate:

    SELECT count(*) FROM auth.users;
    SELECT count(*) FROM app.users;
    -- spot-check that app.users.id has a corresponding auth.users.id

If the backup did NOT include `auth`, treat Auth state as an **external
recovery dependency** and restore it separately with the Auth provider's
own tooling. V2-H.4.4 does not fabricate identity recovery.

## 14. RLS validation

    SELECT c.relname, c.relrowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname='app' AND c.relkind='r'
    ORDER BY c.relname;

Expected: `t` for all 15 tenant-scoped tables, `f` only for
`app.product_chunks` (by design) and `app.schema_migrations`.

Cross-tenant denial smoke test with disposable tenants (never real ones):

    BEGIN;
    SET LOCAL app.current_org_id = '00000000-0000-0000-0000-000000000000';
    SELECT count(*) FROM app.tasks; -- must be 0 for a foreign org
    COMMIT;

## 15. Role validation

Cluster-level roles are not part of the database dump unless the backup
manifest declares `scope.include_roles: true`. The current default is
`false`, so in practice:

- If the manifest says `include_roles: false` — the validator SKIPS this
  step. The platform (managed Postgres provisioning, or a controlled
  operator action) is responsible for creating `app_user` and
  `dispatcher_role` with the correct attributes before the application
  connects. Do NOT relax role checks in the restore tool to make a
  restore pass; provision the roles.
- If the manifest says `include_roles: true` — the backup contains an
  encrypted `.roles.sql` artifact. Automated role restoration is not yet
  implemented (deferred to a future phase). Until then, apply it manually
  against the target cluster:

      psql -d <target> -v ON_ERROR_STOP=1 -f <id>.roles.sql

  Then re-run validation.

Verification query (only when roles are expected):

    SELECT rolname, rolbypassrls FROM pg_roles
    WHERE rolname IN ('app_user','dispatcher_role');

Expected when in scope: `app_user` with `rolbypassrls = f`;
`dispatcher_role` with `rolbypassrls = t`. Do not broaden privileges to
make a restore pass.

## 16. Application smoke test

Against the restored target only:

- open a connection with the application role
- SELECT from `app.organizations`, `app.projects`, `app.tasks`
- confirm migration ledger returns 12 rows
- confirm `vector` extension is loaded
- confirm `app.product_chunks` exists

Do NOT run: live AI calls, Stripe, GitHub, Temporal workflows, email
sending, external web research.

## 17. Startup order

Only after every validation in §11 is green:

1. Database ready and validated.
2. `migrate --dry-run` clean.
3. Auth state confirmed (or explicitly deferred per §13).
4. Application DB smoke test passes.
5. Start `apps/web`.
6. Start `apps/worker` (single instance first).
7. Start dispatcher.
8. Temporal/outbox reconciliation only under V2-H.4.6 procedures.

**Do not start workers or dispatcher during the restore window.**

## 18. Temporal boundary

V2-H.4.4 restores the **application database** only. It does NOT reconcile:

- Temporal workflow histories
- Temporal task queues or schedules
- original `temporal_workflow_id` values
- outbox re-dispatch semantics
- cancellation reconciler behavior

That boundary is V2-H.4.6 — Temporal / Outbox Restore Safety. The
architecture treats production Temporal persistence as a **separate
recovery domain** from the application DB (per V2-H.4.2 D3).

## 19. Success criteria

- `restore` CLI exits 0.
- `restore_status: "ok"` in the JSON report.
- All validation steps `ok: true`.
- Manual spot checks in §13–§16 pass.

## 20. Failure criteria

Any of:

- non-zero exit from the CLI
- any validation step `ok: false`
- `migrate --dry-run` reports `drift` or `pending`
- RLS missing on any expected table
- required role missing
- `vector` extension missing
- ledger count/version/checksum mismatch

## 21. Abort conditions

Stop immediately and do NOT start the application if:

- restore target nonempty and `RESTORE_ALLOW_NONEMPTY` was not explicitly set
- preflight verify failed (checksum, size, decrypt)
- pg_restore returned non-zero
- any post-restore validation failed
- RLS is missing or partial
- ledger drift or pending migrations exist

## 22. Security warnings

- The encrypted backup contains PII, auth hashes, audit records, LLM
  prompts/responses, and business data. Treat the artifact like a
  production secret.
- Never log, echo, or commit `BACKUP_ENCRYPTION_KEY`, connection strings,
  or plaintext dumps.
- The restore CLI never writes plaintext to the repository; temp files
  land in `os.tmpdir()` and are removed in a `finally` block.
- Do not run `restore` against any target that cannot be positively
  classified as disposable.

## 23. Data loss / RPO notes

- The restore reflects whatever point-in-time the backup captured.
- Any commits to the application DB after the backup timestamp are lost.
- No attempt is made to synthesize newer state. Chain restores forward
  only via new backups or explicit operational decisions.
- V2-H.4.2 D4 sets the working RPO target at class B (hourly/sub-hourly);
  achieving that in practice requires the backup schedule to actually
  produce hourly backups. This runbook does not assert that schedule
  exists.

## 24. Handoff to V2-H.4.6

The following MUST remain unimplemented in V2-H.4.4 and are handed to
V2-H.4.6:

- Temporal workflow history inspection after restore
- outbox event deduplication across restore boundaries
- stale lease detection in the post-restore window
- reconciliation of `workflow_runs` projections vs. Temporal
- cancellation reconciler guardrails during restore

Until V2-H.4.6 exists, operators must keep workers and dispatcher
stopped after restore until the environment is deliberately reconciled
by hand under a separate approved procedure.
