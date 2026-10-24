# H.4.7I recovery drill — demonstration runbook

V2-H.4.7I — controlled backup-and-restore demonstration.

> **Scope.** This document explains how to run
> `scripts/recovery-drill-v2h47i.sh` and how to read its output. It is an
> operator-facing companion to the script, not a production recovery
> procedure. The drill proves the backup and restore CLIs work end-to-end
> against disposable local containers. It does **not** establish RPO/RTO,
> prove PITR, or validate cross-region recovery.

## 1. Purpose and scope

The drill exercises the real, committed backup and restore CLIs (V2-H.4.3
and V2-H.4.4) against two disposable PostgreSQL 16 containers on the local
host:

- **Source** container `v2h47i-drill-src`, database `postgres`.
- **Target** container `v2h47i-drill-tgt`, database `test_restore_1`.

Within a single run the script:

1. Migrates the source database with the repository's migration runner
   (`apps/worker/src/scripts/migrate.ts`).
2. Seeds a minimal fixture (one organization, user, project, task,
   account, and lead).
3. Runs `apps/worker/src/scripts/backup.ts` against the source, producing
   one encrypted dump and one manifest under a per-run
   `/tmp/v2h47i-backup-*` directory.
4. Runs `apps/worker/src/scripts/restore.ts` against the empty target.
5. Compares row counts for eight tables on source vs target.
6. Confirms 15 RLS-enabled tables and 12 migration-ledger rows on the
   target.
7. Re-runs the restore CLI against the now-non-empty target and requires
   exit code 1 (the fail-closed non-empty-target refusal).
8. Removes only the containers it created, verified by a per-run
   ownership label.

**What the drill establishes:** the backup and restore CLIs behave
correctly end-to-end against a real PostgreSQL 16 database with `pgvector`
installed, on a developer host running the local Docker daemon.

**What the drill does not establish:**

- Recovery-point objective (RPO) or recovery-time objective (RTO).
- Point-in-time recovery (PITR). The drill takes one logical dump; it
  does not exercise WAL replay, streaming replication, or snapshot
  recovery.
- Cross-region or cross-provider recovery. Everything runs on the local
  Docker daemon on `127.0.0.1`.
- Performance or scale. The fixture is minimal by design.
- Readiness for production recovery. See
  `docs/regional-resilience-discovery.md` for what remains
  `DECISION REQUIRED`.

## 2. Prerequisites

The script itself verifies only two:

- `docker` on `PATH` (line 115).
- Cached local image `pgvector/pgvector:pg16` (line 116). The script
  refuses to pull.

The rest are implicit host assumptions:

- `git` — used to resolve the repository root
  (`git rev-parse --show-toplevel`). Run the script from inside the
  repository.
- `lsof` — used to check whether ports 55556 and 55557 are already
  bound. On macOS and most Linux distributions `lsof` is present; on a
  minimal container image it may not be, and the port check silently
  passes when `lsof` is absent.
- `mktemp`, `head`, `tr`, `find`, `wc`, `node`, `npx` — used by the
  script directly.
- `openssl` **or** readable `/dev/urandom` — used to generate the
  per-run ownership token. `openssl` is preferred; `od` reading
  `/dev/urandom` is the fallback. If neither is available the script
  exits with code 4 before creating anything.
- `apps/worker` dependencies installed — the drill invokes `npx ts-node
  --transpile-only` for `migrate.ts`, `backup.ts`, and `restore.ts`.
- Ports 55556 and 55557 free on `127.0.0.1`.
- Container names `v2h47i-drill-src` and `v2h47i-drill-tgt` not already
  in use (per `docker ps -a`).
- Docker daemon reachable by the current user (the script does not use
  `sudo`).

Supported host: a developer workstation with Docker Desktop (as used in
this project's Phase 36.1–36.2 executions) or a Linux host with Docker
installed. **Not yet validated on Ubuntu CI** — see §7.

## 3. Running the drill

From the repository root:

    DRILL_ALLOW_DESTRUCTIVE=1 bash scripts/recovery-drill-v2h47i.sh

The environment variable `DRILL_ALLOW_DESTRUCTIVE=1` is mandatory. Without
it the script prints the destructive-action notice and exits 2 without
touching Docker. Setting the variable to `1` authorizes the script to:

- create two named containers on the local Docker daemon,
- bind ports 55556 and 55557 on `127.0.0.1`,
- create and remove a temporary backup directory and an ephemeral
  encryption key under `/tmp/v2h47i-*`,
- remove those two containers at exit, but only if their ownership label
  matches the current run's token.

It authorizes nothing outside the local Docker daemon. No image is pulled,
no remote system is contacted, no pre-existing container, volume, or
database is touched.

Optional overrides:

    SRC_PORT=55556 TGT_PORT=55557   # change host ports (defaults shown)

The container-internal port 5432 and the database names are fixed by the
script.

## 4. Expected results

A successful run ends with `DRILL PASSED` followed by this summary block
(quoted verbatim from lines 330–349 of the script; `<...>` markers denote
values produced at runtime):

    === DRILL SUMMARY ===
    Source:            v2h47i-drill-src (127.0.0.1:<SRC_PORT>/postgres)
    Target:            v2h47i-drill-tgt (127.0.0.1:<TGT_PORT>/test_restore_1)
    Backup artifacts:  /tmp/v2h47i-backup-XXXXXX
    Backup ID:         bkp-<timestamp>-<sha>-daily
    Encryption key:    ephemeral, discarded on exit

    Verified:
      - Real backup CLI: exit 0
      - Manifest present and JSON-valid
      - Real restore CLI: exit 0
      - Row counts match across 8 tables
      - RLS enabled on 15 target tables
      - Migration ledger: 12 rows
      - Negative case (non-empty target): exit 1

    Cleanup runs automatically on exit.

How to interpret each line:

**Backup CLI success.** Lines 244–257 require the backup CLI's exit code
to be 0, exactly one `*.manifest.json` in the backup directory, one
`*.dump.enc` alongside it, and the manifest to parse as JSON. Any failure
here aborts with a specific `[abort]` message before the restore stage
begins.

**Restore CLI success.** Lines 275–278 require the restore CLI to exit 0
against the empty target. The script captures the manifest basename as
`BACKUP_ID` and reuses it for the negative case, so an inconsistent ID
would fail the second invocation too.

**Row-count comparison.** Lines 282–294 compare row counts across exactly
these eight tables, and each must match:

    app.organizations  app.users  app.projects  app.tasks
    app.accounts  app.leads  app.product_chunks  app.schema_migrations

A mismatch prints `  [MISMATCH] <table>: src=<N> tgt=<M>` and exits 3
with `[abort] <count> row-count mismatches`. No mismatch prints
`  [OK] <table>: src=<N> tgt=<N>` for all eight.

**RLS and ledger checks.** Lines 297–305 assert exactly 15 RLS-enabled
tables in the `app` schema on the target and exactly 12 rows in
`app.schema_migrations`. Either mismatch aborts with a specific message;
they are not aggregated.

**Expected non-empty-target refusal.** Lines 308–326 re-run the restore
CLI against the now-non-empty target and require exit code 1. Any other
exit code fails the drill (`[abort] negative case expected exit 1, got
N`). A successful negative case prints `negative case ok: exit=1`.

**Cleanup output.** On exit the trap (lines 75–108) prints and acts:

    [cleanup] rc=0
    [cleanup] removed container <id1>
    [cleanup] removed container <id2>
    [cleanup] removed dir /tmp/v2h47i-backup-XXXXXX
    [cleanup] removed key file

The two container IDs must be the two containers this run created. If
cleanup prints `[cleanup] SKIP <id> (label mismatch; not owned by this
run)`, something is wrong and the run should not be treated as clean.

## 5. Safety and cleanup

The drill is designed so a name collision or ownership ambiguity can
never delete a foreign resource.

**Collision preflight (lines 113–125).** Before any container is created,
the script aborts if:

- `docker` is not on `PATH` (line 115),
- the `pgvector/pgvector:pg16` image is not already cached locally
  (line 116),
- either host port is already listening (lines 117–119),
- either target container name already exists in `docker ps -a`
  (lines 120–124).

Any of these aborts exits 3 before creating anything.

**Per-run ownership token (lines 28–45).** Each run generates a 128-bit
random token from `openssl rand -hex 16`, or from `/dev/urandom` via `od`
if `openssl` is unavailable. If neither is available the script exits 4.
The token is never reused across runs and is never written to disk.

**Ownership label.** Both `docker run` invocations pass
`--label v2h47i.drill.run=<RUN_TOKEN>`. This is the only mechanism by
which the script can recognize a container as belonging to the current
run.

**Verified container IDs (lines 128–150).** After `docker run` returns
an ID, the script runs
`docker inspect --format '{{index .Config.Labels "v2h47i.drill.run"}}'`
on that ID and compares the result against `$RUN_TOKEN`. Only a matching
ID is added to `CREATED_CONTAINERS`. If the label check fails, the
container is left in place and the creation is treated as failed.

**Partial-creation handling (lines 152–168).** If `docker run` fails,
the script queries for a container with the expected name **and** the
current run's label. Only a container that satisfies both is added to
`CREATED_CONTAINERS`. A pre-existing container that merely shares the
name is never touched, and the script prints a diagnostic saying the
resource is left untouched.

**Loopback-only port binding (line 136).** Containers bind `-p
127.0.0.1:<port>:5432`. The database is not reachable from outside the
host.

**Cached-image-only rule (line 116).** The script refuses to run if
`pgvector/pgvector:pg16` is not already present. No implicit pull can
occur.

**Temporary-key handling (lines 224–229).** The encryption key is
generated from 32 bytes of `/dev/urandom`, written to a `mktemp` file
under `/tmp/v2h47i-key-XXXXXX` with `umask 077` in effect, passed to the
backup and restore CLIs by `$(cat "$KEY_FILE")`, and removed by the trap
on exit. It is never printed by the script and never written outside
`/tmp`.

**Cleanup limitations.** Cleanup is best-effort:

- SIGKILL and kernel-level termination cannot be trapped. If the shell is
  killed hard, the trap does not run and containers can remain.
- `docker stop` and `docker rm` are both `|| true` (lines 91–92). If the
  Docker daemon is down or the user lacks permission, cleanup silently
  fails.
- If the host or Docker daemon is abruptly interrupted, some containers
  may remain with the run label. Operators can find them with
  `docker ps -a --filter label=v2h47i.drill.run` and remove them
  manually after confirming the labels are theirs.
- If the run is interrupted between `docker run` succeeding and the
  ownership verify completing, the container carries the current label
  but may not have entered `CREATED_CONTAINERS`. It will also need
  manual inspection and removal.

The script does not attempt to clean up resources it did not create.

## 6. Failure troubleshooting

Every failure path exits with `[abort] <reason>` (exit 3), or with a
specific exit code, before `DRILL PASSED`. There is no silent success.

| Symptom | Cause | What it means |
|---------|-------|---------------|
| `[abort] docker not on PATH` | Docker CLI not installed or not on `PATH` | Install Docker locally. Do not point this drill at a remote daemon you did not intend to use. |
| `[abort] image pgvector/pgvector:pg16 not cached locally (refusing to pull)` | Cached image missing | Pre-pull the image yourself, then re-run. The drill will not pull it. |
| `[abort] port 55556 in use` / `port 55557 in use` | Another process bound the port | Stop the conflicting process or override the port via `SRC_PORT`/`TGT_PORT`. Never stop a process you did not start. |
| `[abort] container v2h47i-drill-src already exists` (or `-tgt`) | A previous drill container is still present | Inspect with `docker ps -a --filter label=v2h47i.drill.run`. Remove it only if its label matches a run you started. Do not delete containers you did not create. |
| `[abort] timeout waiting for v2h47i-drill-src` | Container up but not accepting connections within 60 s | Check the container logs (`docker logs <id>`); the image may be missing pgvector prerequisites, or the host may be resource-starved. |
| `[abort] migrations failed (rc=N)` | Migration runner failed against the source container | Investigate the migration runner directly; the drill does not mask its failures. |
| `[abort] fixture seed failed` | Fixture SQL error | Usually a schema mismatch — migrations did not complete. |
| `[abort] key generation failed` | The ephemeral key file under `/tmp/v2h47i-key-XXXXXX` is empty after the 32-byte generator runs (head -c 32 /dev/urandom \| base64 \| tr -d '\n') | One of `head`, `base64`, `tr` is missing, `/dev/urandom` is unreadable, or the temp directory is not writable. The drill stops before the backup CLI runs. Verify `/dev/urandom` is readable, `base64` and `tr` are on `PATH`, and `$TMPDIR`/`/tmp` is writable. Do not substitute a fixed key — the drill expects a fresh ephemeral key per run. |
| `[abort] backup CLI failed (rc=N)` | Backup CLI exit non-zero | Read the CLI's own output (the drill silences it; the CLI is directly runnable from `apps/worker` for detail). |
| `[abort] expected 1 manifest, found N` | Backup produced zero or multiple manifests | Investigate the backup CLI; the drill requires exactly one. |
| `[abort] encrypted dump missing` | The backup CLI exited 0 and produced exactly one manifest, but `$BACKUP_DIR/$BACKUP_ID.dump.enc` is not a regular file | The manifest's basename does not correspond to an encrypted dump on disk, or the encrypted artefact was written outside `BACKUP_PRIMARY_DIR`. This is a backup-CLI correctness failure, not a drill bug. Run the backup CLI standalone from `apps/worker` with the same env vars the drill sets, and inspect the resulting directory. |
| `[abort] manifest missing` | A manifest was found by `find` moments earlier, but `$BACKUP_DIR/$BACKUP_ID.manifest.json` is not readable at the reconstructed path | A race (the file disappeared between `find` and the `-f` check) or a permission change on the temp directory. Should not happen in a normal run — the reconstructed path is derived from the file `find` just returned. Inspect `$BACKUP_DIR` with `ls -la` before retrying. Do not assume the drill is at fault. |
| `[abort] manifest is not valid JSON` | Manifest corrupted or non-JSON | Investigate the backup CLI; this is a correctness failure, not a flake. |
| `[abort] restore CLI failed (rc=N)` | Restore CLI exit non-zero | Read the CLI's output; likely a preflight failure against a non-disposable target, or a decryption failure. |
| `[abort] N row-count mismatches` | Source and target disagree | The backup/restore chain is incorrect. Do not treat as a flake. |
| `[abort] expected 15 RLS-enabled tables on target, got N` | RLS lost or extra RLS-added tables | Investigate the migration that enables RLS (`004_rls.sql` and others). |
| `[abort] expected 12 ledger rows, got N` | Migration ledger did not transfer | Investigate the backup schema list and the restore behaviour for `app.schema_migrations`. |
| `[abort] negative case expected exit 1, got N` | Restore CLI accepted a non-empty target, or failed for an unrelated reason | The fail-closed refusal in the restore CLI is broken; investigate before assuming the drill is wrong. |
| `[cleanup] SKIP <id> (label mismatch; not owned by this run)` | An ID in `CREATED_CONTAINERS` no longer carries the current run's label | Should not happen — the array is only ever populated with verified-owned IDs. If it appears, inspect `docker inspect <id>` before any action. Do not assume a name match is proof of ownership. |
| `[create_container] WARN: <id> has unexpected ownership label` | `docker run` returned an ID whose label does not match `$RUN_TOKEN` | The container has been left in place deliberately. Do not remove it unless you have independently confirmed it is yours. |

A clean recovery for a stuck drill is to inspect
`docker ps -a --filter label=v2h47i.drill.run` and remove only containers
whose label matches a run you actually started. The drill never suggests
deleting an unknown or pre-existing resource.

## 7. Evidence and limitations

**What has been demonstrated.** The drill ran successfully on the local
development host during Phases 36.1 and 36.2. The Phase 36.2 post-fix
run (the only run after the ownership-label fix landed) produced backup
ID `bkp-20261021T094018Z-5f5bac8-daily` and removed exactly the two
containers it created (IDs `8535d681…` and `7685d470…` in that run's
output), with the full `DRILL PASSED` summary and the four-line
`[cleanup]` block shown in §4. Pre-fix runs during Phase 36.1 also
produced `DRILL PASSED` but did not exercise the ownership-label
verification path that Phase 36.2 introduced. The Phase 36.2 output is a
session record, not a file in this repository; a reviewer who wants a
reproducible demonstration should run the drill themselves per §3.

**Companion regression test.**
`scripts/test-recovery-drill-v2h47i-collision-race.sh` runs the drill
under a fake `docker` on `PATH` that simulates a name collision and
verifies that cleanup performs no `docker stop`/`docker rm` in response.
It also runs a deliberately unsafe name-based cleanup variant to prove
the harness itself detects unsafe behaviour. It does not touch real
Docker. It is not a strict pre-vs-post differential for the exact
pre-36.2 script (that script was already partially safe on the collision
path); the discriminating proof is Test 2 in the test file.

**Platform.** The drill has succeeded on the local macOS development host with Docker Desktop (Phases 36.1–36.2; see the local evidence above) and on GitHub Actions using the hosted `ubuntu-24.04` runner. Manual workflow `Linux recovery drill` run #1, at commit `48ae582b204aab359b9fa7bd9069e9638d3dedc5` on 2026-10-24, completed with status **Success** in 54 seconds. The workflow pulls `pgvector/pgvector:pg16`, runs the collision-race test, and then runs the real backup-and-restore drill. This establishes successful execution of the workflow on a Linux CI runner, not production recovery readiness.

**What has not been validated.**

- **Archived per-run cleanup evidence.** The Linux workflow completed successfully, but this repository does not store a separate exported transcript of the run's final cleanup lines or container IDs. Consult `Linux recovery drill` run #1 in GitHub Actions for per-run details; do not infer specific removed container IDs from the green job status alone.
- **Production-shaped infrastructure.** No managed PostgreSQL, no PITR
  archive, no cross-region replication, no scheduled backup, no
  failover mechanism. The drill is a functional test of the CLIs, not a
  rehearsal of a production recovery.
- **Scale.** The fixture is one row per entity. Nothing in the drill
  measures throughput, timing, or storage behaviour under realistic
  volume.

**Why this does not establish RPO/RTO or prove PITR.** RPO and RTO are
properties of a production recovery system: how often backups are taken,
how far back WAL is retained, how long restore-from-archive actually
takes. The drill exercises a single logical dump and a single restore
against a container on `127.0.0.1`. It cannot produce a numerical RPO or
RTO, and it does not touch PITR at all. Those questions live in
`docs/regional-resilience-discovery.md` and are marked
`DECISION REQUIRED` there. The drill does not change those decisions.

**Relationship to the other runbooks.** This document covers the local
demonstration drill only. For operator-facing recovery procedures see
`docs/database-restore-runbook.md`, `docs/database-rollback-runbook.md`,
and `docs/temporal-outbox-recovery-runbook.md`. For the backup contract
see `docs/database-backup.md`.
