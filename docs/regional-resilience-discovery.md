# Regional Resilience Discovery Report

V2-H.4.7A — discovery, architecture analysis, and decision register.

> **Read this first.** This document is a discovery report, not a
> production runbook. It does NOT claim that regional resilience is
> implemented. It does NOT claim production recovery readiness. Where a
> capability has not been verified in a production environment, that
> fact is stated explicitly. Where a decision requires production
> information that the repository does not contain, the item is
> `DECISION REQUIRED`.

## 1. Executive summary

The repository contains a complete, tested recovery foundation built
across V2-H.4.3 through V2-H.4.6:

- encrypted logical backups with checksums and manifests (V2-H.4.3)
- a tested restore procedure with fail-closed destination guardrails
  (V2-H.4.4)
- a rollback and emergency runbook (V2-H.4.5)
- a Temporal/outbox recovery gate and read-only reconciliation CLI
  (V2-H.4.6)

None of these components depend on a specific production region,
provider, or IaC tooling. They are all runnable by an operator with
`DATABASE_URL_SUPERUSER`, a backup directory, and an encryption key.

What the repository does **not** contain:

- any chosen production cloud provider, region, or deployment platform
- any scheduled backup job (no cron, no CI schedule, no systemd unit)
- any backup health monitoring or alerting
- any cross-region replication
- any database standby or promotion mechanism
- any traffic-routing, DNS, or ingress failover control
- any cloud object-storage integration (S3/GCS/Azure); the interface
  exists, but the concrete destination is a local directory
- any key-management story beyond "the operator must hold
  `BACKUP_ENCRYPTION_KEY`"
- any fencing mechanism to prevent two application deployments from
  dispatching against the same outbox stream

Every regional-resilience capability that depends on production
topology is therefore `DECISION REQUIRED` or `UNKNOWN`. No regional
failover has been implemented. **The report's final decision is
`READY FOR ARCHITECTURE DECISIONS`, not `READY FOR REGIONAL RESILIENCE`.**

## 2. Baseline and repository evidence

| Item | Value |
|------|-------|
| Starting HEAD | `6d86f71e9bee887a8110a02026580ce8acc131e3` |
| Branch | `main` |
| Working tree | clean |
| Prior phases closed | H.4.3 (`1f2ef0b`), H.4.4 (`89c29eb`), H.4.5 (`1b607e0`), H.4.6 (`6d86f71`) |
| Migrations | 12 files, `001_base.sql` sha256 `55bf4d322ac8e6fd25b16ef0d97128425aa10b601dffac7e11b942b80c644775` |

Repository evidence inspected:

- `docker-compose.yml` — dev-only stack
- `apps/web/Dockerfile`, `apps/worker/Dockerfile` — production images, platform-agnostic
- `.github/workflows/ci.yml` — typecheck + offline regression only
- `packages/database/` — migrations, repositories, transaction helpers
- `apps/worker/src/backup/*.ts` — 16 files (V2-H.4.3, V2-H.4.4)
- `apps/worker/src/recovery/*.ts` — 4 files (V2-H.4.6)
- `apps/worker/src/scripts/*.ts` — CLIs and focused test suites
- `docs/database-backup.md`
- `docs/database-bootstrap.md`
- `docs/database-restore-runbook.md`
- `docs/database-rollback-runbook.md`
- `docs/database-incident-record-template.md`
- `docs/temporal-outbox-recovery-runbook.md`
- `infra/searxng/`, `infra/temporal/dynamicconfig/` — dev config only

Absent (searched for, not found):

- any Terraform / Pulumi / CloudFormation
- any Kubernetes / Helm / Kustomize manifests
- any deploy/ or .deploy/ directory
- any cloud-provider SDK dependency in root or worker package.json
- any scheduler / cron / monitoring / OpenTelemetry / Prometheus config
- any DNS / traffic-routing config

## 3. Verified component / failure-domain map

The map below is a **logical** component map. It does not assert a
physical topology because none is established in the repository. Any
physical placement is labelled `UNKNOWN`.

| # | Component | Current implementation | Placement | Persistence | Region dependence | Failover | Evidence | Status |
|---|-----------|-----------------------|-----------|-------------|-------------------|----------|----------|--------|
| 1 | Web (Next.js) | `apps/web/` + `apps/web/Dockerfile` | UNKNOWN | stateless | UNKNOWN | none in repo | Dockerfile, package.json | A |
| 2 | Worker (Temporal SDK) | `apps/worker/src/worker.ts` | UNKNOWN | stateless | UNKNOWN | none in repo | worker.ts | A |
| 3 | Dispatcher | `apps/worker/src/dispatcher/index.ts` | co-located with worker | stateless (leases in DB) | UNKNOWN | none in repo | dispatcher/index.ts | A |
| 4 | Application PostgreSQL | `docker-compose.yml` for dev; provider UNKNOWN for prod | UNKNOWN | persistent | UNKNOWN | none in repo | migrations + pool configs | E |
| 5 | Auth (GoTrue) | self-hosted in dev; provider UNKNOWN for prod | UNKNOWN | persistent (`auth.*` tables) | UNKNOWN | none in repo | docker-compose.yml, 001_base.sql | E |
| 6 | Temporal frontend | `temporalio/auto-setup` in dev; provider UNKNOWN for prod | UNKNOWN | n/a | UNKNOWN | none in repo | docker-compose.yml | E |
| 7 | Temporal persistence | shares dev Postgres; prod topology UNKNOWN | UNKNOWN | persistent | UNKNOWN | none in repo | docker-compose.yml; V2-H.4.2 D3 | E |
| 8 | Backup primary destination | `BACKUP_PRIMARY_DIR` (absolute path) | UNKNOWN | local FS (operator-provided) | UNKNOWN | none | backup/config.ts, docs/database-backup.md | B |
| 9 | Backup secondary destination | `BACKUP_SECONDARY_DIR` (optional, absolute path) | UNKNOWN | local FS | UNKNOWN | none | backup/destination.ts | B |
| 10 | Encryption key | `BACKUP_ENCRYPTION_KEY` env (base64 32 bytes) | operator-held | n/a | UNKNOWN | none | backup/crypto.ts | B |
| 11 | DNS / traffic routing | absent | UNKNOWN | n/a | UNKNOWN | none | — | D |
| 12 | Logs / audit | `app.audit_events` + stdout JSON logs | UNKNOWN | DB + stdout | UNKNOWN | none | auditRepository.ts, logger | B |
| 13 | External providers | OpenAI/Ollama, SearXNG/Brave | operator-configured | n/a | UNKNOWN | none in repo | ai/* | B |
| 14 | Recovery gate | `TASK_RECOVERY_MODE` env | operator-set | n/a | n/a | manual | recovery/mode.ts, worker.ts | A |
| 15 | Reconciliation CLI | `npm run reconcile` | operator-run | n/a | n/a | n/a | scripts/reconcile.ts | A |

Status key:

- **A** — implemented and verified offline (unit + behavioral tests pass)
- **B** — implemented but not dynamically verified against a production
  environment
- **C** — documented but not implemented
- **D** — absent
- **E** — unknown because production infrastructure has not been selected

## 4. Current backup / restore capability

### 4.1 Backup

| Capability | Status | Evidence | Limitation |
|-----------|--------|----------|------------|
| `pg_dump --format=custom` | **A** | backup/dump.ts; V2-H.4.3 dyn test | none |
| AES-256-GCM encryption | **A** | backup/crypto.ts + test | key must be operator-held |
| SHA-256 + manifest | **A** | backup/manifest.ts, verify.ts | none |
| Primary destination | **A** | backup/config.ts | absolute path; no cloud integration |
| Secondary copy | **A** | backup/destination.ts | **local filesystem only**; not independent of primary if both dirs on same host |
| Retention (7d daily / 4w weekly) | **A** | backup/retention.ts + test | **not scheduled**; must be run manually |
| Health check | **A** | backup/health.ts | **not monitored**; must be run manually |
| Backup age monitoring | **D** | — | none |
| Automatic scheduling | **D** | — | no cron / timer / CI schedule |
| Object-storage integration | **C** | docs/database-backup.md §"two trust domains" | interface exists but concrete S3/GCS/Azure adapter not implemented |
| IAM / credential boundary | **C** | — | documented as operator responsibility |
| Key rotation | **D** | — | not implemented |
| Key backup | **C** | — | documented gap in V2-H.4.5 §16 |
| Restore trigger | **C** | docs/database-restore-runbook.md | manual only |

**Operational consequences:**

- The "two trust domains" property is only true if the operator places
  `BACKUP_PRIMARY_DIR` and `BACKUP_SECONDARY_DIR` on genuinely
  independent storage (different host, different mount, different
  provider). The repository does not enforce this. A misconfiguration
  (both on same disk) silently degrades the design to single-trust-domain.
- Neither directory has a repository-owned encryption-at-rest wrapper.
  If the operator's chosen volume is not encrypted, the encrypted
  `.dump.enc` files still protect the **plaintext dump**, but the
  `.manifest.json` files (which contain SHA-256 but no secrets) and the
  encrypted blobs themselves would be readable to anyone with volume
  access. Encryption of the **volume** is `DECISION REQUIRED`.
- No automation means **no evidence** that backups are being taken at
  any particular cadence in production. The RPO claim (below) cannot be
  substantiated from repository evidence alone.

### 4.2 Restore

| Capability | Status | Evidence | Limitation |
|-----------|--------|----------|------------|
| `pg_restore` integration | **A** | restore-engine.ts; H.4.4 drill | none |
| Destination guardrails | **A** | restore-config.ts; 24 focused tests | refuses non-disposable targets by design |
| Pre-flight integrity check | **A** | restore-engine.ts | none |
| Post-restore schema/RLS/role/ledger validation | **A** | restore-validate.ts | role check is scope-aware (manifest `include_roles`) |
| Migration dry-run | **A** | restore-validate.ts (calls H.3 runner) | none |
| Fixture row-count check | **A** | restore-validate.ts | requires caller-supplied fixture descriptor |
| Operator approval gate | **C** | docs/database-restore-runbook.md | procedural, not automated |
| Production verification | **B** | — | never run against a production-shaped environment |

### 4.3 Recovery gate / reconciliation (V2-H.4.6)

| Capability | Status | Evidence | Limitation |
|-----------|--------|----------|------------|
| `TASK_RECOVERY_MODE` gate | **A** | recovery/mode.ts, worker.ts; 13 focused tests | controls only this repo's worker |
| Dispatcher pause | **A** | dispatcher/index.ts | none |
| Lease-recovery pause | **A** | leaseRecovery.ts | none |
| Cancellation-reconciler pause | **A** | cancellationReconciler.ts | none |
| Reconciliation CLI | **A** | reconcile.ts; 24 focused tests | read-only; offline-tested only |
| Classification (5 categories) | **A** | recovery/classify.ts | conservative defaults documented |
| Auto-repair of conflicts | **D** | — | deliberately out of scope |
| Controls independently deployed Temporal workers | **D** | — | out of scope; documented |

## 5. Temporal and outbox dependency analysis

Per V2-H.4.2 D3, production Temporal persistence is a **separate recovery
domain** from the application database. The V2-H.4.6 gate and reconcile
implement the operator-facing consequences of that separation:

- The recovery gate pauses this repo's worker + dispatcher + lease
  recovery + cancellation reconciler.
- The reconcile CLI reports, per `workflow_runs` row, one of:
  `CONSISTENT`, `REVIEW_REQUIRED`, `CONFLICT`, `TEMPORAL_UNAVAILABLE`,
  `INSUFFICIENT_EVIDENCE`.
- Resume requires `all_consistent: true` plus incident-lead approval.

### Behavioural analysis under regional failure

| Scenario | Current behaviour | Safe? |
|----------|-------------------|-------|
| **A. App DB region unavailable, Temporal healthy** | App cannot run. Temporal keeps accepting/mutating workflows for other consumers. | ⚠️ Depends: workflow activities write back to app DB → activity retries. This is not a supported operating mode; requires operator intervention. |
| **B. Temporal unavailable, app DB healthy** | Worker cannot connect (`NativeConnection.connect` fails at boot). Dispatcher's `workflow.start()` will fail; retryable errors leave outbox `DISPATCHING` and lease expiry reclaims. | ⚠️ Degraded; recovery gate prevents unbounded retry. |
| **C. Both unavailable** | Total outage. | ❌ Requires restore-from-backup (H.4.4). |
| **D. App DB restored to earlier point, Temporal newer** | Reconciliation will classify affected rows as `CONFLICT` / `REVIEW_REQUIRED`. No auto-repair. | ⚠️ Operator intervention required. |
| **E. Workers resume before reconciliation** | The recovery gate is the guard. If the operator ignores it, outbox `PENDING` rows will be re-dispatched; `REJECT_DUPLICATE` prevents second execution, but projection inconsistency persists. | ❌ Unsafe. The runbook forbids it. |
| **F. Secondary app DB behind primary** | No such mechanism exists in the repo. Manual DB replication would need its own promotion semantics. | ❌ Not supported today. |
| **G. Secondary DB and Temporal recover to different points** | Same as D — reconciliation surfaces it. | ⚠️ Operator must decide. |
| **H. Region returns after failover; both process work** | **No fencing exists.** This is the split-brain hazard (see §9). | ❌ Unsafe. Requires platform-specific fencing. |

## 6. Auth dependency analysis

- In dev, Auth (GoTrue) runs against the same Postgres as the app.
  `auth.users` is created by GoTrue; `app.users` mirrors it via the
  `app.sync_user_from_auth` trigger installed conditionally by
  `001_base.sql`.
- In production, the Auth provider is **UNKNOWN** (V2-H.4.2 D2).
- The backup scope default is `app,auth` — the `auth` schema is
  included when present. `scope.include_auth` is recorded in the
  manifest.
- If application DB is restored but Auth state is newer (or vice versa),
  the `users_id_fkey` FK (installed conditionally) will reject or
  orphan rows. `app.organization_memberships.user_id` cascades.
- `SUPABASE_JWT_SECRET` is an **application secret outside the
  database**. Losing it invalidates outstanding sessions. It is not
  in the backup. It must be managed separately.
- Cross-region Auth recovery is **DECISION REQUIRED**. The repository
  does not contain enough information to specify it.

## 7. RPO / RTO feasibility

### Targets (from V2-H.4.2)

| Item | Value | Status |
|------|-------|--------|
| D4 — RPO | Class B (hourly / sub-hourly) | PROPOSED DEFAULT — NOT APPROVED |
| D5 — RTO | STANDARD (tens of minutes to a few hours) | PROPOSED DEFAULT — NOT APPROVED |

### Configured capability

| Component | Configured | Notes |
|-----------|-----------|-------|
| Backup cadence | none | no scheduler |
| Backup completion | seconds (local) | measured in H.4.3 drill: ~1s for small DB |
| Secondary copy | local FS | not independent unless operator separates |
| Retention | daily 7, weekly 4 | CLI-only, no automation |
| Restore duration | ~2s (small disposable DB) | measured in H.4.4 drill |
| Restore validation | seconds | all offline |
| Migration dry-run | seconds | offline |
| Temporal reconcile | seconds per row | offline; production latency unknown |
| Operator decision latency | minutes to hours | unmeasured |

### Measured performance

Two data points exist, both against small disposable databases:

- V2-H.4.3 backup drill: `pg_dump` ~0.4s, encrypt + manifest ~0.1s.
- V2-H.4.4 restore drill: full pipeline (locate → verify → decrypt →
  `pg_restore` → 14 validation steps) completed in **2 seconds** against
  the same small DB.

These are **not** production-representative. Any claim that Class B RPO
is achievable today is unsupported: there is no schedule, no monitoring,
no off-site copy, and no production topology.

### Honest assessment

| Question | Answer |
|----------|--------|
| Can we claim Class B RPO today? | **No.** No automated schedule exists. |
| Can we claim STANDARD RTO today? | **No.** No production topology; no verified restore; no operator roster. |
| What is the current effective RPO? | **Unbounded** in the sense that no restore points are being produced. |
| What is the current effective RTO? | **Unbounded** — no recovery path is operational in production. |

Both D4 and D5 remain **PROPOSED DEFAULT — NOT APPROVED**.

## 8. Regional recovery strategy comparison

| Option | Data-loss risk | RTO | Cost / complexity | Split-brain risk | Auth | Temporal | Outbox dup. | Encryption key | Testability | Prereqs |
|--------|---------------|-----|-------------------|------------------|------|----------|-------------|----------------|-------------|---------|
| **A. Backup + restore into replacement region** | Up to RPO window | Hours+ | Low / Moderate | None (single active) | Must be restored separately | Must be reconciled (H.4.6) | Low (H.4.6 gate) | Operator-held | High (drills) | Backup schedule; region provisioning; DNS; key management |
| **B. Warm standby** | RPO-minutes if async replicated; 0 if sync | 10s of minutes | High | Moderate — needs fencing | Warm Auth required | Shared Temporal or reconcilable | Managed by gate | Replicated key required | Moderate | Replica setup; promotion policy; fencing |
| **C. Cross-region DB replication with controlled promotion** | Replica lag; potential 0 with sync | Minutes | High | **High** — split-brain central | Same as B | Same as B | Same as B | Replicated key required | Moderate–High | Promotion tooling; fencing; monitoring |
| **D. Active/passive application deployment** | Same as C | Minutes | High | High | Same as B | Same as B | Same as B | Replicated key required | Moderate | LB/failover; DB promotion |
| **E. Multi-region active/active** | **Very high** unless CRDT / partition-aware design | Low for reads, low for writes | Highest | **Critical** | Global Auth | Global Temporal | **Outbox dup. very likely** | Global KMS | Very hard | Complete redesign of outbox/idempotency + fencing + queue partitioning |

**Constraints drawn from the codebase:**

- The outbox dispatcher uses `FOR UPDATE SKIP LOCKED` against **one**
  database. This does **not** protect against two independent database
  primaries.
- The Temporal workflow ID is deterministic (`task-<taskId>`), and
  `REJECT_DUPLICATE` prevents a second execution — but only against the
  **same** Temporal namespace.
- There is **no fencing mechanism** anywhere in the repo.

Option E is therefore **not safe** with the current design. Options
C and D are safe only with a fencing mechanism and a controlled
promotion procedure; neither exists today. Option B has similar
requirements. Option A has the fewest prerequisites and matches the
current implementation, at the cost of the largest data-loss window.

**The report does not select an option.** Selecting one requires the
D1–D10 decisions below.

## 9. Fencing and split-brain analysis

| Control | What it protects | What it does **not** protect |
|---------|------------------|------------------------------|
| Dispatcher leases (`FOR UPDATE SKIP LOCKED`) | Concurrent dispatchers on **one** database | Two independent database primaries |
| Outbox status + 30s lease | Stuck dispatcher recovery on one DB | Two writers on two DBs |
| Deterministic Temporal workflow ID + `REJECT_DUPLICATE` | Duplicate start on **one** Temporal namespace | Duplicate start on two Temporal namespaces; different workflow IDs; two clusters |
| Task UNIQUE `(organization_id, idempotency_key)` | Duplicate task creation on one DB | Two databases |
| `TASK_RECOVERY_MODE=paused` gate | This repo's worker + dispatcher | Any other worker; any other process |
| Reconcile CLI | Detects projection divergence | Prevents divergence |
| `SELECT ... FOR UPDATE` in cancellation cleanup | Races within one DB | Cross-DB races |

**Conclusion:** there is **no** fencing mechanism that prevents two
application deployments from writing to the same task/outbox stream.
Preventing simultaneous primaries is **DECISION REQUIRED** and requires
a platform control (e.g. K8s lease, cloud-managed failover group,
single-writer lock at the DB layer, external leader election).

## 10. Regional failure matrix

Columns: scenario / impact / immediate containment / evidence / candidate recovery / prerequisites / hard stop / owner / verification / status.

| # | Scenario | Impact | Containment | Candidate recovery | Prerequisites | Hard stop | Owner | Verification | Status |
|---|----------|--------|-------------|-------------------|--------------|-----------|-------|-------------|--------|
| 1 | Web region unavailable | Users cannot reach web | If old region can still write, fence it | Option A | DNS control; region provisioning | Old region still writable with no fencing | Platform | LB health; login | DECISION REQUIRED |
| 2 | Worker region unavailable | No new workflow starts; running workflows continue | None needed unless DB unreachable | Option A | Region provisioning | none | Platform | Task throughput | DECISION REQUIRED |
| 3 | Dispatcher unavailable | Outbox accumulates | None | Restart elsewhere | Redeploy mechanism | DB unreachable | Platform | Outbox drain | DECISION REQUIRED |
| 4 | Primary DB region unavailable | Total outage | Fence web/worker if still running | Option A or B or C | Promotion tooling; backup | Two primaries writable | Data | H.4.4 validations | DECISION REQUIRED |
| 5 | Auth unavailable | Login fails | None | Restore Auth from backup or provider failover | Auth topology | Auth newer than DB | Security | Login; membership read | DECISION REQUIRED |
| 6 | Temporal unavailable | No new workflow starts; existing workflows pause | None | Temporal provider failover | Temporal topology | Two Temporal namespaces active | Platform | Workflow list; worker connect | DECISION REQUIRED |
| 7 | Backup primary unavailable | Backup generation fails | Preserve artifacts already written | Fix primary store | Secondary intact | Secondary corrupt too | Platform | `npm run backup:health` | DECISION REQUIRED |
| 8 | Secondary backup unavailable | Backup command fails (two-trust-domain) | Investigate | Fix secondary | Primary intact | Both corrupt | Platform | health check | DECISION REQUIRED |
| 9 | Encryption key unavailable | Backups unrecoverable | Restore key from operator escrow | Key escrow process | Escrow exists | No escrow | Security | Deep verify | DECISION REQUIRED |
| 10 | Primary-region destruction | Total outage incl. backups if local | Fence | Option A | Independent secondary exists | Secondary in same region | Data | Full restore drill | DECISION REQUIRED |
| 11 | Network partition between regions | Both sides may run | Activate fence | Depends on topology | Fencing mechanism | Two writers | Platform | Fence inspection | DECISION REQUIRED |
| 12 | Two DB primaries writable | **Split-brain** | Fence one side immediately | Manual reconciliation | Fencing available | Neither can be cleanly fenced | Platform | App-level row checks | **HARD STOP** |
| 13 | DB restored; Temporal newer | Projection divergence | H.4.6 gate | Reconcile + per-record resolution | Live Temporal reachable | Multiple CONFLICTs | Data | `npm run reconcile` | DOCUMENTED (H.4.6) |
| 14 | Temporal restored; DB newer | Workflows referencing missing tasks | H.4.6 gate | Same as above | Live Temporal reachable | Same | Data | Same | DOCUMENTED (H.4.6) |
| 15 | Regional recovery passes DB but fails RLS | Tenant-isolation breach risk | Halt restart | Investigate policies | RLS check from H.4.4 §14 | RLS still failing | Security | H.4.4 §14 query | DOCUMENTED (H.4.4) |
| 16 | Regional recovery passes DB but fails Temporal reconcile | State divergence | H.4.6 gate | Manual per-record | Reconcile tool | Unresolved conflicts | Data | `npm run reconcile` | DOCUMENTED (H.4.6) |

Status key: `IMPLEMENTED` / `DOCUMENTED` / `NOT IMPLEMENTED` / `DECISION REQUIRED`.

## 11. Proposed logical recovery sequence

This is a **logical** sequence. It contains **no** executable commands
for the production platform, because the platform is `DECISION REQUIRED`.
Placeholders are marked `<PLACEHOLDER>`.

1. Declare incident; assign incident lead (H.4.5 §3).
2. Identify failed region and affected services.
3. Determine whether the failed region could still accept writes.
   `<PLACEHOLDER: platform tooling>`
4. Establish fencing / traffic-isolation for the failed region.
   `<PLACEHOLDER: DNS / LB / DB-promotion tooling>`
5. Verify availability of an independent backup and the matching
   encryption key.
6. Select the approved recovery point (backup ID) and record it.
7. Provision a replacement database in the recovery region.
   `<PLACEHOLDER: provider provisioning>`
8. Restore using `docs/database-restore-runbook.md`.
9. Confirm all 14 H.4.4 validation steps pass, including RLS.
10. Keep `TASK_RECOVERY_MODE=paused`. Do not start workers/dispatchers.
11. Run `npm run reconcile`; preserve the JSON output.
12. Review every `CONFLICT` / `REVIEW_REQUIRED` /
    `TEMPORAL_UNAVAILABLE` / `INSUFFICIENT_EVIDENCE` entry.
13. Record approvals in the incident record template.
14. Resume components only per the recovery decision; unset
    `TASK_RECOVERY_MODE` only after `all_consistent: true` and
    incident-lead approval.
15. Validate application and tenant isolation (H.4.4 §14).
16. Monitor for duplicate dispatch, task failures, data divergence, and
    audit continuity.
17. Preserve old-region resources until an authorized disposition
    decision.

## 12. Decision register

Status key: **CONFIRMED BY USER** / **VERIFIED FROM IMPLEMENTATION** /
**PROPOSED DEFAULT — NOT APPROVED** / **DECISION REQUIRED**.

| ID | Question | Status | Recommended option | Evidence | Owner | Downstream |
|----|----------|--------|---------------------|----------|-------|------------|
| D1 | Production DB provider | DECISION REQUIRED | Managed Postgres (Supabase-compatible or self-managed) | docker-compose is dev-only | Platform | Backup primitives; promotion |
| D2 | Production Auth topology | DECISION REQUIRED | GoTrue against same DB, or hosted provider | 001_base.sql conditional FK | Security | Auth recovery; JWT secret handling |
| D3 | Production Temporal topology | DECISION REQUIRED | Separate persistence from app DB | V2-H.4.2 D3 | Platform + Application | Reconciliation; failure modes |
| D4 | RPO target | PROPOSED DEFAULT — NOT APPROVED | Class B (hourly / sub-hourly) | V2-H.4.2 §4 | Business | Backup schedule; retention |
| D5 | RTO target | PROPOSED DEFAULT — NOT APPROVED | STANDARD | V2-H.4.2 §5 | Business | Failover option; drills |
| D6 | Cross-region backup requirement | DECISION REQUIRED | At minimum, secondary backup outside primary region | V2-H.4.2 §10 | Business + Platform | Trust-domain design |
| D7 | Auth in DR scope | DECISION REQUIRED | Yes (auth schema included) | manifest.scope.include_auth | Security | Restore ordering |
| D8 | Temporal / DB consistency strategy | DECISION REQUIRED | Recovery-gate + reconcile (H.4.6) as interim; long-term TBD | V2-H.4.6 | Application | Restart policy |
| D9 | Backup trust-domain requirement | DECISION REQUIRED | Two independent domains | V2-H.4.2 §10 | Business | Secondary adapter choice |
| D10 | Retention | PROPOSED DEFAULT — NOT APPROVED | daily 7, weekly 4 | V2-H.4.2 §D10 | Business | Storage cost |
| **D11** | **Regional strategy (Options A–E from §8)** | **DECISION REQUIRED** | A as interim; C later only with fencing | §8 | Business + Platform | All regional work |
| **D12** | **Fencing mechanism** | **DECISION REQUIRED** | Platform-specific single-writer lock | §9 | Platform + Data | Split-brain prevention |
| **D13** | **Backup scheduling platform** | **DECISION REQUIRED** | Cron / systemd / cloud scheduler | R7 empty | Platform | Whether Class B RPO is attainable |
| **D14** | **Backup health monitoring** | **DECISION REQUIRED** | `npm run backup:health` on schedule + alerts | R7 empty | Platform | Detect silent backup failure |
| **D15** | **Encryption key escrow** | **DECISION REQUIRED** | Offline escrow / KMS | backup/crypto.ts | Security | Recovery when key unavailable |
| **D16** | **Secondary storage provider** | **DECISION REQUIRED** | S3-compatible / GCS / Azure Blob | backup/destination.ts is local FS | Platform | Cross-region backup independence |
| **D17** | **Traffic routing / DNS failover control** | **DECISION REQUIRED** | Provider-native DNS/LB | No ingress config | Platform | Containment speed |
| **D18** | **Production recovery operator roster** | **DECISION REQUIRED** | Named roles per H.4.5 §3 | H.4.5 §3 marked DECISION REQUIRED | Business | Who can approve C-class actions |
| **D19** | **Regional placement** | **DECISION REQUIRED** | Primary + recovery region pair | none | Platform | Latency; regulatory |
| **D20** | **Volume-level encryption for backup destinations** | **DECISION REQUIRED** | Provider-side or LUKS | backup/destination.ts | Platform + Security | Data-at-rest for backup volume |

## 13. Production facts still unknown

- cloud provider and region
- managed vs. self-managed Postgres
- Auth provider choice
- Temporal hosting (Cloud vs. self-hosted)
- web/worker/dispatcher runtime (containers on what?)
- DNS / LB control surface
- backup volume configuration
- encryption key escrow
- operator roster and on-call
- monitoring stack
- customer data residency requirements
- regulatory constraints (if any)

All of the above are **DECISION REQUIRED** per §12.

## 14. Recommended implementation roadmap

Each item lists: gap, scope, prerequisite, data-loss if deferred, test
evidence required. **None is implemented by H.4.7A.**

| Phase | Gap | Scope | Prereq | If deferred | Test evidence |
|-------|-----|-------|--------|-------------|---------------|
| V2-H.4.7B | No scheduler for backups | Scheduled `npm run backup` on operator-selected platform | D13, D16 | RPO still unbounded | Scheduled runs recorded; `backup:health` shows fresh manifest daily |
| V2-H.4.7C | No monitoring for backup health | Cron `npm run backup:health` + alert on exit != 0 | D14 | Silent failures undetected | Alerts fire in test env |
| V2-H.4.7D | Key escrow absent | Escrow procedure + recovery drill | D15 | Backups unrecoverable on key loss | Recover from escrow in isolated env |
| V2-H.4.7E | Secondary store is local FS | Concrete S3/GCS/Azure adapter | D9, D16 | Two-trust-domain only if operator separates disks | Upload + download + verify round trip against bucket |
| V2-H.4.7F | No fencing mechanism | Platform-specific single-writer lock | D11, D12 | Split-brain possible | Two-writer simulation rejected |
| V2-H.4.7G | No regional failover | Adopt one of §8 Options B/C/D and implement | D11 | Regional loss = total outage | Region-loss drill |
| V2-H.4.7H | RPO/RTO unmeasured | Measure against production-shaped env | D4, D5, D13 | Targets unverified | Recorded measurement per drill |
| V2-H.4.7I | Recovery drills never run against production-shaped env | First production-shaped drill | All of the above | RTO claim unfounded | Full drill report |

Ordering: B, C, D, E can proceed once D13/D14/D15/D16 are approved and
do not depend on the regional strategy decision. F–I require D11/D12.

## 15. Explicit out-of-scope items

Not part of V2-H.4.7A. Each requires separate authorization:

- implementing any regional strategy
- provisioning cloud resources
- creating DNS or LB configuration
- writing Terraform / Kubernetes / cloud manifests
- implementing object-storage backup adapters
- implementing KMS / escrow
- changing any existing environment variable or its semantics
- adding monitoring / alerting agents
- running failover drills
- exposing any new CLI or HTTP endpoint

## 16. Final decision

**A. V2-H.4.7A READY FOR ARCHITECTURE DECISIONS** — actual architecture
and recovery gaps have been documented with evidence; no infrastructure
changes were made.

This is **not** approval to implement regional infrastructure. Every
step toward regional resilience is blocked on one or more of the
`DECISION REQUIRED` items in §12.

---

## Appendix — evidence index

| File | Purpose |
|------|---------|
| `docker-compose.yml` | dev topology; single shared Postgres; self-hosted GoTrue; Temporal auto-setup |
| `apps/web/Dockerfile`, `apps/worker/Dockerfile` | production images; platform-agnostic |
| `.github/workflows/ci.yml` | typecheck + offline regression only |
| `packages/database/migrations/001_base.sql` | base schema; conditional auth FK/trigger |
| `packages/database/src/repositories/outboxRepository.ts` | `FOR UPDATE SKIP LOCKED` + 30s lease |
| `apps/worker/src/dispatcher/index.ts` | `REJECT_DUPLICATE`; `reconcileExistingWorkflow` |
| `apps/worker/src/dispatcher/leaseRecovery.ts` | reclaim path; gate |
| `apps/worker/src/dispatcher/cancellationReconciler.ts` | describe + cancel; gate |
| `apps/worker/src/temporalClient.ts` | lazy connection; `TEMPORAL_ADDRESS` |
| `apps/worker/src/worker.ts` | startup; `TASK_RECOVERY_MODE` short-circuit |
| `apps/worker/src/env.ts` | env validation |
| `apps/worker/src/backup/*.ts` | 16 files |
| `apps/worker/src/recovery/*.ts` | 4 files |
| `apps/worker/src/scripts/{backup*,restore,reconcile,test-*}.ts` | CLIs + tests |
| `docs/database-backup.md` | V2-H.4.3 contract |
| `docs/database-restore-runbook.md` | V2-H.4.4 |
| `docs/database-rollback-runbook.md` | V2-H.4.5 |
| `docs/database-incident-record-template.md` | V2-H.4.5 |
| `docs/temporal-outbox-recovery-runbook.md` | V2-H.4.6 |

No physical architecture diagram is drawn because none is verifiable
from the repository.
