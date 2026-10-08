# Database backup contract

V2-H.4.3 — repository-owned backup foundation.

## Overview

The backup tooling creates an encrypted logical dump of the application
database (and, when configured, the Supabase `auth` schema), writes a
checksum-bound metadata manifest alongside it, and optionally copies the
result to an independent secondary destination for a second trust domain.

This document covers **backup only**. Restore, disaster recovery
procedures, and Temporal reconciliation are handled in later phases
(V2-H.4.4 onwards).

## Scope

Default schemas included in every backup:

- `app` — application schema, including `app.schema_migrations`
- `auth` — Supabase GoTrue auth schema (in scope per V2-H.4.2 §D7)

Cluster-level roles are captured only when `BACKUP_INCLUDE_ROLES=1`
(schema-level roles are recreated by migration `003_roles.sql`; role
passwords are never stored).

Explicitly excluded from this phase:

- Temporal persistence (separate recovery concern per V2-H.4.2 §D3)
- Any Supabase-managed schema other than `auth`
- Non-`app` extension state (extensions are recreated by migrations)

## Format

`pg_dump --format=custom` (compressed binary). Output is written to a
temporary path, encrypted with AES-256-GCM, then atomically renamed. A
plaintext dump never appears at a final path.

## Commands

All commands run from `apps/worker` (or via `--workspace=worker`):

    npx ts-node src/scripts/backup.ts             # create a backup
    npx ts-node src/scripts/backup.ts --json      # machine-readable success output

    npx ts-node src/scripts/backup-verify.ts                    # newest backup
    npx ts-node src/scripts/backup-verify.ts --id <backup-id>   # specific backup
    npx ts-node src/scripts/backup-verify.ts --deep             # also decrypts and checks plaintext SHA-256

    npx ts-node src/scripts/backup-retention.ts             # dry run (default)
    npx ts-node src/scripts/backup-retention.ts --apply     # actually delete

    npx ts-node src/scripts/backup-health.ts                # always JSON to stdout

npm aliases (from `apps/worker`):

    npm run backup
    npm run backup:verify
    npm run backup:retention
    npm run backup:health

## Required environment

- `DATABASE_URL_SUPERUSER` — used as `pg_dump --dbname`
- `BACKUP_PRIMARY_DIR` — absolute path, must be outside the repository
- `BACKUP_ENCRYPTION_KEY` — base64 of exactly 32 random bytes

## Optional environment

- `BACKUP_SECONDARY_DIR` — absolute path, distinct from primary. When set,
  two-trust-domain mode is enabled: the backup command fails if the
  secondary copy fails.
- `BACKUP_SCHEMAS` — comma-separated schema names, default `app,auth`
- `BACKUP_INCLUDE_ROLES` — `1` to also capture cluster roles
- `BACKUP_RETENTION_CLASS` — `daily` (default) or `weekly`
- `PG_DUMP_PATH` — path to `pg_dump` (default: `pg_dump`)
- `PG_DUMP_CONTAINER` — if set, `pg_dump` runs via `docker exec` inside
  that container (useful when the host has no `pg_dump`)
- `PG_DUMP_CONTAINER_CONN` — the `--dbname` value reachable **inside**
  that container (e.g. `postgres://postgres:postgres@postgres:5432/agentic`)
- `BACKUP_HEALTH_MAX_AGE_SECONDS` — freshness threshold used by the health
  check (default 48h; no business SLO is embedded in the code)

## Encryption

AES-256-GCM. The encrypted blob is self-describing:

    [ magic "AGBKP001"  8 bytes ]
    [ iv                 12 bytes ]
    [ auth tag           16 bytes ]
    [ ciphertext        remainder ]

Neither the plaintext dump nor the encryption key is ever written to the
manifest. The manifest records only SHA-256 of plaintext, SHA-256 of
ciphertext, and base64 of the IV and tag for operational inspection.

The key is supplied exclusively through `BACKUP_ENCRYPTION_KEY` and is
never logged, committed, or written to disk by this tool.

Generate a key:

    openssl rand -base64 32

## Naming

Backup id: `bkp-<utc-compact>-<short-git-sha>-<retention-class>`

    bkp-20261008T144600Z-addf3c8-daily

Artifacts per backup:

    <backup-id>.dump.enc         (encrypted pg_dump output)
    <backup-id>.manifest.json    (metadata + checksums)
    <backup-id>.roles.sql        (only when BACKUP_INCLUDE_ROLES=1)

## Manifest

Plaintext JSON. Contains no secrets. Fields:

- `manifest_version` — currently `1`
- `backup_id`
- `created_at`
- `git_commit`
- `migration_range.from` / `.to`
- `db_engine`, `db_version`
- `pgvector_required`
- `backup_format` — `pg_dump-custom`
- `scope.schemas`, `scope.include_roles`, `scope.include_auth`
- `retention_class`
- `artifacts.dump_plain.{sha256,bytes}`
- `artifacts.dump_encrypted.{filename,sha256,bytes,algorithm,iv_base64,tag_base64}`
- `artifacts.roles_sql` — `null` unless roles were captured

## Verification

    npm run backup:verify

Verifies file presence, size, and SHA-256 of the encrypted artifact against
the manifest. `--deep` additionally decrypts and compares plaintext
SHA-256. Exit code 0 = ok, non-zero = failure.

## Retention

Policy (from V2-H.4.2 §D10):

- daily: retain 7
- weekly: retain 4

Safety guarantees:

- the newest valid backup is never deleted
- malformed manifests are skipped, not deleted
- nothing outside `BACKUP_PRIMARY_DIR` (or `BACKUP_SECONDARY_DIR`) is
  deleted
- `--dry-run` is the default; `--apply` is required to delete

## Health

    npm run backup:health

Emits a JSON `HealthReport` and returns:

- exit 0 — `healthy`
- exit 2 — `degraded` (e.g. secondary missing, or backup older than
  `BACKUP_HEALTH_MAX_AGE_SECONDS`)
- exit 3 — `unhealthy` (checksum mismatch, primary missing, secondary
  mismatch)
- exit 4 — `no-backups` (nothing valid found)

No Prometheus/OpenTelemetry integration is added in this phase.

## Failure semantics

- pg_dump failure → no encrypted artifact, no manifest, non-zero exit
- encryption failure → same
- manifest write failure → same; encrypted artifact is left in place but
  is never considered complete without a manifest
- post-write verification failure → non-zero exit
- secondary copy failure (when enabled) → non-zero exit; primary artifact
  is left in place but overall result is FAIL
- the backup command never reports success with a partially written
  artifact present

## Operational sequence

1. Run `npm run backup`.
2. Confirm exit 0.
3. Run `npm run backup:health`; expect status `healthy`.
4. Periodically run `npm run backup:verify --deep` on old backups.
5. Periodically run `npm run backup:retention` and inspect the plan;
   then `--apply` when satisfied.
6. Never place `BACKUP_PRIMARY_DIR` or `BACKUP_SECONDARY_DIR` inside the
   repository working tree; the tool refuses this.

## What this phase does NOT provide

- restore
- disaster-recovery runbook
- Temporal reconciliation
- cross-region replication
- approval SLA, distributed rate limiting, provider fallback
- S3/GCS/Azure integration

Those belong to later V2-H.4 phases (V2-H.4.4 through V2-H.4.8).

## Restore prerequisites (forward note)

A full restore is out of scope for V2-H.4.3 (see V2-H.4.4), but the
backup's contents imply this requirement:

Because the dump is taken with `--schema=app`, `pg_dump` records the
reference to the `public.vector` type used by `app.product_chunks`, but
the `vector` extension itself (created by migration `011`) lives in
`public` and is **not** included in the dump.

Two valid restore sequences therefore exist:

1. Empty database → apply migrations `001`–`012` → `pg_restore` the
   decrypted backup's data.
2. Empty database → `CREATE EXTENSION IF NOT EXISTS vector;` →
   `pg_restore` the decrypted backup.

Attempting `pg_restore` on a database that lacks the `vector` extension
will fail on `app.product_chunks` only; all other application tables will
restore successfully. This is expected behaviour and matches how
`pg_dump --schema` normally interacts with extensions.

V2-H.4.4 will codify one of these sequences as the official restore
runbook.
