# Backup Readiness Gap Register

**Review date:** 2026-10-24
**Repository baseline:** `4b38ecb`
**Status:** Functional backup foundation verified; production readiness not established.

## 1. Evidence currently available

| Area | Evidence | What this proves |
|---|---|---|
| Backup generation | `docs/database-backup.md`; backup foundation tests | Encrypted logical dumps, checksum-bound manifests, and failure handling are implemented and tested. |
| Encryption | AES-256-GCM; key supplied through `BACKUP_ENCRYPTION_KEY` | The backup tool protects dump contents. It does not establish recoverability if the key is lost. |
| Backup verification | `backup-verify.ts`, including `--deep` | Artifact integrity and, with deep verification, decrypted plaintext integrity can be checked. |
| Retention | `backup-retention.ts` | Retention operations exist; dry-run is the default and `--apply` is required for deletion. |
| Health checks | `backup-health.ts` | A health report and exit codes exist; automated alert delivery is not implemented. |
| Secondary destination | Optional `BACKUP_SECONDARY_DIR` | A second copy can be written to another local filesystem path. This alone does not prove an independent trust domain. |
| Functional recovery | Linux recovery drill workflow run #1, commit `48ae582`, succeeded on 2026-10-24 in 54 seconds | The collision-race test and real containerized backup-and-restore drill completed successfully on Ubuntu 24.04. |
| Regular CI | Commit `4b38ecb`; green GitHub Actions run | The pinned Ubuntu runner, action upgrades, type checks, and offline regression suite passed. |
| Production recovery objectives | `docs/regional-resilience-discovery.md` | RPO/RTO targets remain unapproved and unproven. |

The Linux drill exercises a controlled disposable database, not production-shaped infrastructure. The repository does not archive a separate transcript of the drill's final cleanup messages and container IDs.

## 2. Gap register

Priority meanings:
- **P0:** Decision or prerequisite that blocks responsible implementation.
- **P1:** Core operational control required before claiming production backup readiness.
- **P2:** Production recovery, regional resilience, or organizational readiness.

| ID | Priority | Gap and current evidence | Decision / dependency | Acceptance criteria |
|---|---|---|---|---|
| G-01 | P0 | RPO and RTO are not approved. D4 proposes Class B hourly/sub-hourly RPO; D5 proposes STANDARD RTO. Both remain unapproved. | Business approval of D4 and D5; production topology and operating model | Written, approved targets with definitions, owners, measurement method, and explicit service scope. Do not claim targets before they are measured. |
| G-02 | P0 | No scheduled backup job exists. The backup CLI must currently be invoked by an operator or external mechanism. | D13: scheduling platform; D16: storage destination; approved RPO | Approved scheduler, documented cadence, monitored executions, and evidence that successful restore points are produced at the required frequency. |
| G-03 | P0 | Health-check functionality exists, but no automated health monitoring or alert delivery is documented. The default freshness threshold is 48 hours and is not a business SLO. | D14: monitoring and alerting; approved backup cadence | Scheduled health checks; tested alert delivery on failure, stale backup, missing secondary, and integrity failure; documented response procedure. Thresholds must align with approved objectives. |
| G-04 | P0 | No encryption-key escrow or verified recovery procedure is established. Losing the required key can make encrypted backups unusable. | D15: offline escrow or KMS; Security ownership | Recover the key through the approved escrow process in an isolated environment and pass deep backup verification and restore. No production secret is placed in the repository. |
| G-05 | P0 | The secondary destination implementation is local filesystem-based. Independent storage is not established merely by configuring a second directory. | D9: trust-domain requirement; D16: secondary storage provider; D6: cross-region requirement | Select and approve a provider and trust-domain design; upload, retrieve, checksum-verify, decrypt, and restore an artifact from the independent destination. Demonstrate the intended failure isolation. |
| G-06 | P0 | Daily retention of seven and weekly retention of four are documented as proposed defaults; D10 is not approved. Retention execution is not scheduled. | D10: retention approval; D13: scheduler | Approved retention policy, dry-run review, safe scheduled application, audit evidence, and tests proving valid recoverable backups are retained. |
| G-07 | P1 | Production database provider, region placement, volume encryption, and regional recovery topology remain unresolved. | D1, D6, D19, D20; Platform and Security | Approved production architecture specifying primary and recovery locations, storage encryption, backup location, access controls, and failure boundaries. |
| G-08 | P1 | Authentication-provider topology and cross-region Auth recovery are unresolved even though the backup defaults include the `auth` schema. | D2 and D7; Security and Platform | Document the authoritative Auth system, secrets and dependencies, backup scope, restore ordering, and a tested recovery procedure. |
| G-09 | P1 | Temporal persistence is a separate recovery concern and is not covered by the database backup contract. DB/Temporal consistency and recovery behavior remain unresolved. | D3 and D8; Application and Platform | Define persistence topology, recovery ordering, reconciliation behavior, and tests for interrupted or duplicated workflow/outbox activity. |
| G-10 | P1 | No approved production recovery operator roster is established. | D18: named roles, permissions, and approval responsibilities | Document primary and backup operators, access requirements, escalation path, and who may authorize high-impact recovery actions. |
| G-11 | P2 | Regional failover and a single-writer fencing mechanism are not implemented. | D11: regional strategy; D12: fencing; D17: routing/DNS | Select a regional strategy, prove that conflicting writers are prevented, test promotion and traffic routing, and document rollback and failback. |
| G-12 | P2 | The existing successful Linux drill is intentionally small and does not establish production RTO, realistic-scale performance, PITR, or cross-region recovery. | Approved D4/D5 targets; production-shaped environment; applicable topology decisions | Execute and record a production-shaped recovery exercise, including elapsed recovery time, recovered data point, dependency restoration, verification results, and comparison with approved targets. |

## 3. Implementation ordering

The resilience discovery document specifies that the scheduling, monitoring, key-escrow, and secondary-storage workstreams can proceed after their relevant decisions are approved. Regional fencing and downstream regional recovery work depend on the regional strategy and fencing decisions.

Recommended sequence:

1. **Decision gate:** approve RPO/RTO, retention, scheduling platform, monitoring and alerting, key escrow, and secondary storage/trust-domain requirements.
2. **Operationalize backups:** implement scheduled execution, alerting, escrow recovery, independent secondary storage, and retention enforcement.
3. **Verify operational controls:** exercise missed schedules, stale backups, alert delivery, secondary-store failures, key recovery, and isolated restore.
4. **Resolve production topology:** approve database, Auth, Temporal, regional placement, storage encryption, routing, fencing, and operator ownership.
5. **Measure recovery:** conduct production-shaped drills and evaluate results against approved RPO/RTO targets.

## 4. Readiness decision

**Current status: NOT PRODUCTION-READY.**

The tested backup and restore foundation and the successful Ubuntu 24.04 recovery drill are useful evidence of functional correctness. They do not establish scheduled backup production, monitoring, key escrow, an independent remote trust domain, approved RPO/RTO, PITR, or regional failover.

Do not declare production recovery objectives achieved until decisions are approved, required controls are operational, and measured recovery evidence supports the claims.

## 5. Source documents

- `docs/database-backup.md`
- `docs/database-restore-runbook.md`
- `docs/recovery-drill-v2h47i.md`
- `docs/regional-resilience-discovery.md`
