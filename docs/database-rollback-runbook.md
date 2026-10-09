# Production Rollback and Emergency Recovery Runbook

V2-H.4.5 — documentation-first phase.

> **This runbook is a procedure document. It does not itself implement any
> capability.** Where a capability does not yet exist, the corresponding
> step is labelled `NOT IMPLEMENTED`, `DECISION REQUIRED`, or `PLACEHOLDER`.
> Do not treat any instruction here as evidence that a mechanism exists.

## 1. Purpose and scope

This document defines how an operator should respond safely when the
Agentic AI SaaS is in an active or suspected incident. It covers:

- defective application releases
- migration incidents
- data loss or corruption
- backup failures
- restore failures and aborts
- security / tenant-isolation incidents
- the Temporal / outbox consistency boundary
- the decision matrix that ties these together

It reuses — and does not redefine — the actual commands from:

- `docs/database-backup.md` (V2-H.4.3)
- `docs/database-restore-runbook.md` (V2-H.4.4)
- `docs/database-bootstrap.md` (V2-H.3)

## 2. Severity and containment principles

Three universal principles:

1. **Preserve evidence first.** Do not destroy logs, backups, dumps, or
   the current database state to "clean up". Investigate from evidence.
2. **Stop the bleeding, then diagnose.** Containment before root cause.
   Correctness before speed.
3. **Fail closed.** When unsure, do less. An unverified recovery is worse
   than a paused service.

Severity is ranked by blast radius, not by symptom volume:

- **S1** — tenant isolation breach, cross-tenant data exposure, or
  confirmed data loss affecting any customer
- **S2** — production write path broken, schema mismatch, restore failed,
  backup missing or invalid
- **S3** — single feature broken, no data loss, no cross-tenant exposure
- **S4** — cosmetic or non-blocking

## 3. Operator roles

Roles are **generic**. Where the organization has not assigned them, the
row is `DECISION REQUIRED`.

| Role | Responsibility |
|------|----------------|
| Incident Lead | Owns the incident. Approves destructive actions. |
| Application Owner | Owns the app code, deployment, and feature flags. |
| Database / Recovery Operator | Executes backup, restore, migration, DB actions. |
| Security / Privacy Owner | Owns tenant-isolation and PII incidents. |
| Business Data Owner | Decides data-loss tolerance and business-impact calls. |

Role assignments for the current team = **DECISION REQUIRED**.

Approval classification for actions in this runbook:

- **A** — safe for the on-call operator alone (read-only or trivially
  reversible)
- **B** — requires second-person review
- **C** — destructive; requires Incident Lead approval
- **D** — prohibited until V2-H.4.6 or another prerequisite completes

## 4. Incident decision tree


## 5. Application rollback procedure

**Terminology.** "Application rollback" means returning to a previously
approved application release. It **does not** revert database schema and
it **does not** repair data. Those are separate operations (§6, §7).

### Step 5.1 — Detect and assess

- What symptom is observed? (error rate, wrong output, broken endpoint,
  missing feature)
- Is it S1 / S2 / S3 / S4? (§2)
- Is data being written incorrectly right now?

### Step 5.2 — Contain or roll back (decision)

- If writes are actively wrong → contain first. Do not roll back while
  writes are still flowing in.
- If the issue is purely read-path (bad rendering, bad output) → app
  rollback may be enough.

### Step 5.3 — Identify last known-good release

**DECISION REQUIRED** — the repository does not define a production
deployment platform or a release registry. The operator must know:

- How releases are tagged (git tag, image digest, commit SHA).
- Where "last known-good" is recorded.
- How to check which release is currently running.

Placeholders (fill in per environment):


### Step 5.4 — Compatibility assessment before rollback

Before rolling back the app to an older commit:

- Compare the current schema against the migration ledger in the running
  database (`npm run migrate -- --dry-run` — safe, read-only).
- Determine whether the current schema contains columns or constraints
  the older code does not know about.
- If the older code is **incompatible** with the current schema, app
  rollback is unsafe. Consider a forward-fix release instead.

> **Never assume an older application version is compatible with the
> current schema.** Migrations are forward-only (§6.4).

### Step 5.5 — Workers and pending jobs

Before rolling back the web app:

- Note which workers are running and which queued tasks exist.
- Contain worker and dispatcher execution (§10) until the rollback is
  complete and validated.
- **Do not** restart workers or dispatcher until:
  - the running release is confirmed, and
  - the database was not restored (if it was, follow §11, §12).

### Step 5.6 — Traffic handling

**DECISION REQUIRED** — this repository does not document a traffic
control mechanism (no ingress config, no load balancer definition, no
feature flag platform).

### Step 5.7 — Perform the rollback

**PLACEHOLDER** — the actual command is deployment-platform-specific:


### Step 5.8 — Validate

In order:

1. Application process reports healthy.
2. Authentication endpoint responds.
3. `npm run migrate -- --dry-run` shows `drift: []` and `pending: []`.
4. `SELECT to_regclass('app.organizations') IS NOT NULL;` returns `t`.
5. RLS spot-check: `SELECT relrowsecurity FROM pg_class WHERE relname='organizations';` returns `t`.
6. Tenant-isolation smoke test with disposable identifiers.
7. Audit and error logs show no new tenant-crossing events.
8. Monitor for at least one full business cycle before declaring success.

### Step 5.9 — Success criteria (application rollback)

All of: §5.8 steps pass, no ongoing data corruption, no S1 exposure
during the incident window.

## 6. Migration incident procedure

**Terminology.** "Database schema rollback" means reversing a schema
change. The repository **does not implement down migrations** (§6.4).
Do not confuse the three operations:

| Operation | Means | Command |
|-----------|-------|---------|
| Application rollback | Redeploy older code | §5 |
| Forward corrective migration | New migration fixing the schema | `npm run migrate` with a new file |
| Database restore | Replace DB state from backup | `npm run restore` (see H.4.4 runbook) |

### 6.1 — Migration fails before committing

The H.3 runner wraps each migration in a single transaction. If the
migration fails, the transaction rolls back. Nothing is left partially
applied for that file.

- **Containment:** no action needed at DB level; runner exit code is
  non-zero.
- **Evidence:** capture the runner's stderr verbatim. Do not re-run yet.
- **Diagnostic:** read the specific SQL error. Determine whether the
  issue is environmental (permissions, missing extension) or logical.
- **Prohibited:** do NOT delete the migration ledger row (there is none
  for a rolled-back migration). Do NOT edit the migration file.
- **Escalation:** Incident Lead + Application Owner.
- **Resume when:** a corrected forward migration is authored (new file,
  next prefix) and reviewed.

### 6.2 — Migration partially changes a non-transactional resource

If the migration issues statements that cannot participate in a
transaction (e.g. `CREATE INDEX CONCURRENTLY`), the H.3 runner will fail
this case. As of the current runner there are no such statements in
001–012. If a future migration introduces one:

- **Containment:** stop all writers immediately.
- **Evidence:** capture the `pg_stat_activity` snapshot, the partial
  object listing (`\d+` of affected tables), and the runner log.
- **Diagnostic:** enumerate what was and was not applied.
- **Prohibited:** do NOT hand-edit the schema to "match" the migration.
  Do NOT silently drop partial objects.
- **Decision branch:**
  - If the partial state is small and reversible → forward corrective
    migration, reviewed by DBA and Application Owner.
  - If not → database restore from the pre-migration backup (H.4.4).

### 6.3 — Migration runner reports schema drift

`npm run migrate -- --dry-run` reports `drift: [...]`. This means a file
already recorded in `app.schema_migrations` no longer matches its
checksum.

- **Containment:** do not run `migrate` without `--dry-run`.
- **Evidence:** record the drifted version + both checksums from the
  runner output.
- **Prohibited:**
  - do NOT edit migration files
  - do NOT delete ledger rows
  - do NOT change recorded checksums
- **Decision:** the correct action is almost always a **database
  restore** to a state that matches the current migration files, or a
  manual reconciliation approved by the Incident Lead and Data Owner.

### 6.4 — Down migrations

**Down migrations do not exist in this repository.** Migrations 001–012
are forward-only by design (V2-H.3). Any statement in this runbook that
appears to "roll back" a schema change must be understood as one of:

1. A new forward migration that undoes the effect, or
2. A restore from a pre-change backup.

**Never describe a down migration as available.**

### 6.5 — Migration ledger incomplete

If `app.schema_migrations` is missing rows relative to the repo's
migration files, and the schema state matches them, the H.3 runner will
classify each migration and record fully-applied ones without
re-executing. If the state is partial, the runner fails closed with
`PARTIAL_OR_DRIFTED`.

- **Containment:** leave the DB as-is. Do not rerun the runner.
- **Evidence:** `SELECT version, checksum FROM app.schema_migrations ORDER BY version;`
- **Prohibited:** do NOT delete ledger rows or manually craft ledger
  entries without a reviewed plan.
- **Escalation:** Application Owner + Incident Lead.

### 6.6 — Application code incompatible with migrated schema

- **Containment:** stop web, workers, dispatcher (§10).
- **Decision:** either a forward corrective migration (preferred) or a
  database restore (last resort — see §7 risks).

### 6.7 — Migration succeeded but application validation failed

- The migration is committed. The schema is what it is.
- Do not attempt to "undo" the migration by editing files.
- Follow §5.4 for compatibility assessment, or a forward fix.

### 6.8 — Database becomes unavailable during a migration

- **Containment:** freeze all writers.
- **Evidence:** Postgres error log; connection errors from the runner.
- **Determine:** was the transaction committed before the failure?
  Check `app.schema_migrations` for the version's ledger row.
- **Decision:**
  - No ledger row → the migration did not commit; safe to retry after
    the DB is restored to health.
  - Ledger row present → the migration committed; treat as "succeeded".
- **Prohibited:** do NOT drop the transaction manually. Do NOT touch the
  ledger without approval.

## 7. Data loss or corruption procedure

### 7.1 — Assess before acting

Answer these, in writing, before touching anything:

1. Is the incident ongoing? (writes still arriving?)
2. Can writes be safely contained? (§10)
3. What evidence must be preserved?
4. What is the last known-good recovery point? (backup ID + timestamp)
5. How much data loss does recovery imply? (compare timestamps)
6. Which business operations would be replayed or lost?
7. Has the recovery destination been validated?
8. Is a full restore actually safer than a targeted correction?

### 7.2 — Containment

Writes must stop before any restore or bulk correction. See §10.

### 7.3 — Choose the recovery class

- **Targeted correction** (preferred when the damaged row set is small
  and bounded):
  - Author an approved SQL script reviewed by DBA + Data Owner.
  - Dry-run against a disposable copy of the affected table.
  - Apply inside a transaction, with `\set ON_ERROR_STOP on`.
  - Record every changed row count in the incident log.
- **Database restore** (needed when damage is broad or uncertain):
  - Follow `docs/database-restore-runbook.md`.
  - Restore into a disposable target first; validate; then cut over.
  - Accept the data-loss window explicitly (§7.4).

### 7.4 — Data-loss window

Restore cannot recover writes made after the backup's timestamp. State
this number explicitly in the incident record — do not claim a specific
RPO unless the configured backup schedule actually supports it
(V2-H.4.2 D4 class B is a target, not an assertion).

### 7.5 — Prohibited without approval

- do NOT drop or truncate production tables
- do NOT overwrite a production DB from a disposable source
- do NOT "fix" RLS by disabling it
- do NOT delete audit rows

## 8. Backup failure procedure

Use the actual commands and env vars from `docs/database-backup.md`.

### 8.1 — Health check


Exit codes: `0` healthy, `2` degraded, `3` unhealthy, `4` no-backups.

### 8.2 — Verify a specific backup


`--deep` additionally decrypts and confirms the plaintext checksum.

### 8.3 — Response by failure mode

| Failure | Response |
|---------|----------|
| No recent backup | Escalate. Do not proceed with destructive recovery. |
| Backup generation fails | Fix root cause (disk, DB access, key, container). Do not mark any artifact successful. |
| Encryption fails | Do not bypass encryption. Fix key handling. |
| Manifest creation fails | Treat backup as incomplete. Do not use. |
| Integrity verification fails | Quarantine the artifact. Do not use. |
| Secondary copy fails | If two-trust-domain mode is enabled, the backup is a failure. Do not report it as healthy. |
| Backup storage inaccessible | Escalate; do not delete the last known-good backup to free space. |
| Backup too old | Only acceptable if the Data Owner explicitly accepts the data-loss window in writing. |
| Backup suspected incomplete | Do not use. Treat as a failure. |

### 8.4 — Prohibited

- do NOT bypass checksum verification
- do NOT weaken encryption requirements
- do NOT label an incomplete backup as successful
- do NOT delete the last known-good backup
- do NOT test a restore against the shared database

## 9. Restore failure and abort procedure

Reuses the actual V2-H.4.4 restore contract (`npm run restore`).

### 9.1 — Safe abort sequence

1. Stop the restore attempt.
2. Do **not** declare recovery successful.
3. Keep web / workers / dispatcher stopped.
4. Preserve logs and the failed artifact's manifest metadata.
5. Prevent accidental use of a partially restored database.
6. Isolate or discard a disposable target that partially received data.
7. For production: require an explicit Incident Lead decision before any
   further destructive action.
8. If retrying, validate a fresh destination from the beginning.

### 9.2 — Failure modes

| Failure | Meaning | Action |
|---------|---------|--------|
| Pre-flight validation fails | Artifact / manifest mismatch | Quarantine. Select another backup. |
| Destination validation fails | Non-disposable or non-empty target | Abort. Fix destination. |
| Decryption fails | Wrong key or corrupted artifact | Do not retry with the same artifact. Preserve it. |
| Restore interrupted | Partial state in destination | Discard target. Recreate clean. |
| Extension missing | `vector` not present | Install prerequisite. Retry on clean target. |
| Role restoration fails | Roles out of scope by default | See H.4.4 §15. Provision roles out-of-band. |
| Ledger invalid | Checksum drift or missing rows | Do not proceed. Investigate. |
| Post-restore integrity checks fail | FK / RLS / schema mismatch | Do not start services. Escalate. |
| RLS / tenant checks fail | Security-critical | **Hard stop.** Follow §11. |
| Smoke test fails | App cannot connect/query | Do not start services. Investigate. |

### 9.3 — Prohibited

- do NOT silently retry a destructive restore
- do NOT reuse a partially restored database
- do NOT remove the only known-good backup during cleanup

## 10. Service containment

Containment means stopping or restricting write-producing processes
before any DB investigation or restore.

### 10.1 — Actual capabilities

The repository ships:

- `apps/web` — Next.js app served via `next start`
- `apps/worker` — Temporal worker (`apps/worker/src/worker.ts`)
- `apps/worker/src/dispatcher` — dispatcher (`index.ts`,
  `leaseRecovery.ts`, `cancellationReconciler.ts`)
- `apps/worker/src/scripts/migrate.ts` — migration runner

Local shutdown is trivially the `docker compose stop` of the relevant
service (dev only). Production shutdown is:

**DECISION REQUIRED** — the production deployment platform is not
defined in the repository. The operator needs to know:

- how to stop each of web / worker / dispatcher independently
- how to prevent new HTTP traffic from reaching the web app
- how to prevent the dispatcher from claiming new outbox events

The CLI commands listed above are true for dev; for production they are
`PLACEHOLDER`.

### 10.2 — Order of shutdown (safe)

1. Stop incoming web traffic (ingress / load balancer).
2. Stop the worker (`PLACEHOLDER` per §16).
3. Stop the dispatcher and cancellation reconciler.
4. Confirm no in-flight Temporal activity is writing to the app DB.
5. Then investigate or restore.

### 10.3 — Prohibited

- do NOT invent a production read-only mode
- do NOT invent an emergency-disable HTTP endpoint
- do NOT add new runtime controls in this phase

## 11. Security and tenant-isolation response

### 11.1 — Trigger conditions

- suspected cross-tenant data exposure
- RLS unexpectedly disabled on a tenant-scoped table
- incorrect `organization_id` on any row
- suspicious auth events
- unauthorised changes to accounts / leads / approvals / outreach
- suspected credential compromise

### 11.2 — Response

1. **Containment:** stop writes (§10). Revoke the affected credentials
   through whatever identity controls exist. **DECISION REQUIRED** —
   the repo does not ship an access-revocation CLI.
2. **Preserve:** do not delete audit_events. Do not rotate JWTs before
   preserving evidence.
3. **Identify:** affected tenants, tables, time window, row counts.
   Scope queries must be parameterised and logged.
4. **Escalate:** Security / Privacy Owner + Incident Lead.
5. **Recover:** choose between targeted correction and restore, per §7.
6. **Verify:** re-run RLS verification (see H.4.4 §14); confirm
   cross-tenant reads return 0 for disposable foreign tenants.
7. **Resume:** only after §11.6 passes and Incident Lead authorises.

### 11.3 — Prohibited

- do NOT weaken RLS
- do NOT grant broader DB roles to "make it work"
- do NOT claim all security incidents require a database restore

### 11.4 — Open gap

If the organisation lacks an emergency access-revocation capability, this
is a documented operational gap. It is not remedied by this phase.

## 12. Temporal / outbox boundary

**This phase does not implement Temporal or outbox recovery.**

The application database and Temporal's persistence are separate recovery
domains in production (V2-H.4.2 D3). Restoring the application DB does
**not** restore Temporal's workflow state. The current dispatcher and
outbox implementation (`apps/worker/src/dispatcher/*`) can, in
combination with a rewind, produce duplicate dispatches or stale-lease
reclaims.

Explicit rules:

- Do **not** assume application DB and Temporal state restore atomically.
- Do **not** automatically restart workers or dispatcher after a
  database restore.
- Do **not** blindly replay outbox events.
- Do **not** invent workflow deduplication guarantees.
- Do **not** assume an old `tasks`/`outbox_events` row corresponds to
  the current Temporal execution state.
- Do **not** perform ad hoc cancellation or workflow deletion as a
  generic recovery strategy.

**Handoff:** reconciliation and restart authorisation are deferred to

> **V2-H.4.6 — Temporal / Outbox Restore Safety.**

Until that phase exists and is approved, a database restore involving
production task or outbox state is **not sufficient authorisation** to
resume workers or dispatchers.

**V2-H.4.6 is NOT IMPLEMENTED.**

## 13. Recovery decision matrix

| Incident | Immediate containment | First diagnostic check | Preferred recovery | Approval | Hard stop | Validation required |
|----------|-----------------------|------------------------|--------------------|----------|-----------|---------------------|
| Defective application release | Stop new traffic to affected surface; freeze dispatcher | Which release is live? Schema compatibility (§5.4) | Application rollback (§5) | A (Incident Lead) | Schema incompatible with older code | §5.8 |
| Schema / migration incompatibility | Stop writers | `npm run migrate -- --dry-run` | Forward corrective migration, else restore | C | Drift or partial state on live DB | H.4.4 §11 + §5.8 |
| Accidental data modification | Stop writers | Which rows, which time window? | Targeted correction, else restore | C | Uncertainty about blast radius | §7 + H.4.4 §11 |
| Missing or invalid backup | Escalate | `npm run backup:health` | Fix backup first; recovery scope then decided by Data Owner | C + Data Owner | No valid backup exists | §8.3 + §14.4 |
| Failed restore | Stop restore | Read full JSON report | Fix cause, retry on clean target | B | RLS / integrity failure | §9.1 |
| Database unavailability | Freeze | Is the DB reachable? | Provider outage → wait; corruption → restore | A → C | Ongoing write errors | §7 + H.4.4 |
| Tenant-isolation incident | Stop writes; revoke credentials | Which tenants/tables? | Contain, correct, verify RLS | **C + Security Owner** | RLS still failing after fix | §11 + H.4.4 §14 |
| Unresolved Temporal / outbox inconsistency | Keep workers/dispatcher stopped | — | **Hand off to V2-H.4.6** | **D** | Any attempt to replay | V2-H.4.6 (not yet implemented) |

## 14. Evidence-record template

A separate template file is available at
`docs/database-incident-record-template.md`. It is a placeholder form;
it defines no data schema and no logging code.

Never include in the record:

- passwords, DB connection strings, JWTs, API keys, encryption keys
- customer PII beyond what is unavoidable for the incident narrative

## 15. Success and abort criteria

### 15.1 — Success criteria (any recovery path)

All of the following must be true, with recorded evidence:

1. Selected application release is running (or DB is running for a
   DB-only recovery).
2. Database connectivity is healthy.
3. `npm run migrate -- --dry-run` reports `drift: []` and `pending: []`.
4. Required schemas, tables, constraints, and (where in scope) roles
   exist — checked via database introspection, not assumptions.
5. Representative DB queries succeed against disposable test
   identifiers.
6. Authentication works as designed.
7. RLS is enabled on all expected tenant-scoped tables.
8. Cross-tenant read test with disposable identifiers returns 0.
9. Data-integrity checks pass (`fk.enforced` → `invalid=0`; ledger row
   count matches).
10. Audit trail preserved.
11. `npm run backup:verify` passes for the reference backup.
12. Incident Lead has recorded the closure decision.

A process exit code of `0` alone is **not** sufficient.

### 15.2 — Abort conditions

Stop immediately if any of:

- target database is uncertain or shared
- chosen backup is unverified
- schema drift is detected
- migration integrity check fails
- RLS check fails
- unexplained FK violations
- recovery scope is not positively known
- Temporal / outbox consistency is unresolved for production
- mandatory approval has not been recorded

## 16. Unresolved production decisions

Each row is `DECISION REQUIRED`. None are resolved by this document.

| Decision | Why it matters | Owner | Evidence required |
|----------|----------------|-------|-------------------|
| Production DB provider | Determines backup primitives and recovery | Platform owner | Provider selection |
| Production Auth topology | In/out of DR scope | Security Owner | Auth hosting model |
| Web/worker/dispatcher deploy method | Determines rollback procedure | Platform owner | Deploy manifest |
| Temporal production topology | Determines reconciliation boundary | Application Owner | Temporal host / namespace |
| Backup destinations + credentials | Determines whether backups are accessible | Platform owner | Env wiring for `BACKUP_PRIMARY_DIR`, `BACKUP_SECONDARY_DIR` |
| Retention enforcement | Determines recovery-point availability | Platform owner | Retention job |
| Actual backup frequency | Determines achievable RPO | Platform owner | Scheduler config |
| Achievable RPO | Business commitment | Business Data Owner | Written target |
| Achievable RTO | Business commitment | Business Data Owner | Written target |
| Authorised recovery operators | Determines who may approve C-class actions | Incident Lead | Access roster |
| Traffic / maintenance controls | Determines containment speed | Platform owner | Ingress control docs |
| External dependency recovery | Determines real RTO | Platform owner | Per-dependency runbook |
| Incident owner | Determines escalation path | Business | Roster |

## 17. References

Real files and commands in this repository:

- `docs/database-backup.md` — backup contract (V2-H.4.3)
- `docs/database-restore-runbook.md` — restore procedure (V2-H.4.4)
- `docs/database-bootstrap.md` — base schema migration contract (V2-H.3)
- `apps/worker/src/scripts/migrate.ts` — migration CLI (H.3)
- `apps/worker/src/scripts/backup.ts` — backup CLI (H.4.3)
- `apps/worker/src/scripts/backup-verify.ts` — verification CLI
- `apps/worker/src/scripts/backup-retention.ts` — retention CLI
- `apps/worker/src/scripts/backup-health.ts` — health CLI
- `apps/worker/src/scripts/restore.ts` — restore CLI (H.4.4)

Real npm scripts (`apps/worker/package.json`):


Real environment variables (from H.4.3 / H.4.4):

- `DATABASE_URL`, `DATABASE_URL_DISPATCHER`, `DATABASE_URL_SUPERUSER`
- `BACKUP_PRIMARY_DIR`, `BACKUP_SECONDARY_DIR`, `BACKUP_ENCRYPTION_KEY`
- `BACKUP_SCHEMAS`, `BACKUP_INCLUDE_ROLES`, `BACKUP_RETENTION_CLASS`
- `PG_DUMP_PATH`, `PG_DUMP_CONTAINER`, `PG_DUMP_CONTAINER_CONN`
- `RESTORE_TARGET_ENV`, `RESTORE_TARGET_URL`, `RESTORE_ARTIFACT_DIR`
- `RESTORE_ARTIFACT_ID`, `RESTORE_ALLOW_NONEMPTY`,
  `RESTORE_PROTECTED_HOSTS`, `RESTORE_PG_RESTORE_PATH`,
  `RESTORE_PG_RESTORE_CONTAINER`, `RESTORE_PG_RESTORE_CONTAINER_CONN`
- `BACKUP_HEALTH_MAX_AGE_SECONDS`

No environment variable beyond this list is referenced by this runbook.

## 18. Handoff to V2-H.4.6

The following MUST remain unimplemented in V2-H.4.5 and are handed off:

- Temporal workflow history inspection after restore
- outbox event deduplication across restore boundaries
- stale lease detection in the post-restore window
- reconciliation of `workflow_runs` projections vs. Temporal
- cancellation reconciler guardrails during restore
- authorisation to restart workers/dispatcher after a production DB
  restore

Until V2-H.4.6 exists and is approved, the safe default after any
production database restore involving task or outbox state is:
**workers and dispatcher remain stopped.**
