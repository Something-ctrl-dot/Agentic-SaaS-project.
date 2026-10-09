# Temporal / Outbox Restore Recovery Runbook

V2-H.4.6 — Temporal / outbox restore safety.

> **Scope.** This runbook covers the interaction between an application
> PostgreSQL restore (V2-H.4.4) and Temporal workflow state. It does NOT
> implement workflow replay, cancellation sweeps, or outbox edits.
> Where a capability does not exist, the step is marked `NOT IMPLEMENTED`,
> `DECISION REQUIRED`, or `PLACEHOLDER`.

## 1. The PostgreSQL-vs-Temporal recovery boundary

The application database and Temporal's persistence are separate
recovery domains in production (V2-H.4.2 D3). Restoring the application
database does **not** restore Temporal's workflow state, and restoring
Temporal does **not** restore the application database.

Consequences after a database restore:

- `app.tasks`, `app.workflow_runs`, `app.outbox_events` may reference
  workflow IDs whose Temporal executions are newer, older, or absent.
- `app.tasks.status` may be behind or ahead of the Temporal execution
  status.
- `app.outbox_events.status` may be `PENDING` even though the workflow
  was already started before the restore. The dispatcher will not know
  this without checking Temporal.

## 2. Why a database restore can rewind outbox state

The dispatcher sets `outbox_events.status = 'DISPATCHED'` **after**
`workflow.start()` returns (see `apps/worker/src/dispatcher/index.ts`).
If a restore is taken from a snapshot that predates that write, the
event reverts to an earlier state (`PENDING`, `DISPATCHING`, or `FAILED`)
while the Temporal execution still exists.

The dispatcher's `workflowIdReusePolicy: 'REJECT_DUPLICATE'` (built into
V2-H.4.3 and earlier) prevents a **second** execution from starting under
the same workflow ID. It does not prevent the application from
producing an inconsistent `workflow_runs` projection or a stuck task.

## 3. Recovery gate — controls and configuration

Environment variable:

- `TASK_RECOVERY_MODE`
  - `normal` (default) — no change from ordinary behaviour.
  - `paused` — the worker process does not connect to Temporal and does
    not start any long-running component: `worker.run()`, `runDispatcher`,
    `runLeaseRecovery`, `runCancellationReconciler` are all suppressed.

Set it in whatever process-manager mechanism runs the worker.
**PLACEHOLDER** — the production deployment platform is not established
in this repository (see V2-H.4.5 §16). In a containerised deployment,
this is a container environment variable; in a systemd unit, an
`Environment=` line; etc.

Validation: `validateWorkerStartupEnv()` parses `TASK_RECOVERY_MODE` at
boot and throws on any value other than `normal` or `paused`.

## 4. How to confirm dispatcher / worker quiescence

After setting `TASK_RECOVERY_MODE=paused` and restarting the worker:

- The lifecycle log line `"worker exiting cleanly from paused startup"`
  appears once at boot.
- The dispatcher logs `"dispatcher suppressed: TASK_RECOVERY_MODE=paused"`.
- Lease recovery logs `"lease recovery suppressed: TASK_RECOVERY_MODE=paused"`.
- Cancellation reconciler logs `"cancellation reconciler suppressed: TASK_RECOVERY_MODE=paused"`.
- No new `app.outbox_events` transitions appear in the DB during the pause.
- No new Temporal workflow executions are started during the pause.

To confirm: read the worker's structured logs; the components will
remain silent (no ticks, no describe calls) until `paused` is unset.

## 5. Running read-only reconciliation


Output: JSON `ReconciliationReport` to stdout. Exit codes:

- `0` — `all_consistent: true` (every record classified `CONSISTENT`).
- `1` — at least one record is not `CONSISTENT`, or Temporal is
  unreachable.
- `2` — fatal (missing config, DB unreachable).

The command reads `app.workflow_runs` joined with `app.tasks` and
`app.outbox_events`, then calls `getHandle(workflowId).describe()` for
each `workflow_id`. **No writes. No `.start()`. No `.cancel()`.**

## 6. Reconciliation status categories

| Category | Meaning |
|----------|---------|
| `CONSISTENT` | State combination matches a known-good pattern (e.g. `outbox DISPATCHED`, Temporal execution present). |
| `REVIEW_REQUIRED` | Plausible but not proven; operator eyes needed. |
| `CONFLICT` | Provably incompatible states (e.g. `outbox PENDING` but Temporal execution exists). |
| `TEMPORAL_UNAVAILABLE` | Could not inspect Temporal (network, auth, timeout). Never reported as `CONSISTENT`. |
| `INSUFFICIENT_EVIDENCE` | Cannot classify (missing IDs, malformed rows). |

The classification rules are implemented in
`apps/worker/src/recovery/classify.ts` and covered by
`apps/worker/src/scripts/test-reconcile.ts` (24 tests).

## 7. Examples of dangerous state combinations

The most important case for this phase — a rewound outbox:

- `outbox_event.status = PENDING` but Temporal execution exists.
  → `CONFLICT`. The dispatcher will not re-start the workflow (it is
  protected by `REJECT_DUPLICATE`), but the projection is inconsistent.

Other cases:

- `task.status = COMPLETED` but Temporal execution is `RUNNING`.
  → `CONFLICT`. The task is presumably wrong.
- `task.status = CANCELLED` and Temporal execution is `RUNNING`.
  → `CONFLICT`.
- `workflow_run.status = RUNNING` but `task.status = COMPLETED`.
  → `CONFLICT`.
- `outbox DISPATCHED` and Temporal execution missing.
  → `REVIEW_REQUIRED`. The workflow may have been wiped, or the
  workflow ID was never valid.
- Cancellation requested and Temporal execution still running.
  → `REVIEW_REQUIRED`. Outcome unknown.

## 8. What operators must NOT do

- Do NOT replay outbox events manually.
- Do NOT edit `app.outbox_events` rows to "fix" a projection.
- Do NOT edit `app.workflow_runs` rows to match Temporal.
- Do NOT call Temporal's `workflow.cancel()` as a generic "cleanup".
- Do NOT delete Temporal history.
- Do NOT run migrations to add recovery-specific columns.
- Do NOT start the dispatcher or worker until the resume criteria in §12
  are met.
- Do NOT trust a `CONSISTENT` classification as proof that business
  semantics are correct — it only proves the state shapes line up.

## 9. Ambiguous workflow starts

If `workflow.start()` times out but Temporal actually accepted the
execution, the outbox stays `DISPATCHING` and the workflow exists. The
dispatcher's retry path **must not** launch a new execution — and it
will not, because:

- The workflow ID is deterministic (`task-<taskId>`).
- The SDK policy is `REJECT_DUPLICATE`.
- `WorkflowExecutionAlreadyStartedError` is caught and routed to
  `reconcileExistingWorkflow`, which `describe()`s and updates the
  projection instead of re-starting.

If the SDK ever returned a different error for this case, the
reconciliation report would surface it as `REVIEW_REQUIRED` or
`CONFLICT`. There is **no** path that silently starts a second execution.

## 10. Cancellation limitations

`handle.cancel()` is a **request**. It does not guarantee the workflow
stopped. The cancellation reconciler polls with `describe()` and only
converges the projection when Temporal reports a terminal status.

After a database restore, a cancellation may be "in flight" from the
pre-restore period while the restored `app.tasks` row shows the
pre-request state. The reconcile report classifies this as
`REVIEW_REQUIRED`, never as `CONSISTENT`.

## 11. Corrections require separate authorization

The reconcile command is **read-only**. If a record needs correction
(e.g. `outbox DISPATCHED` with a missing workflow, or a `CONFLICT`
requiring a projection update), the operator:

1. Preserves the reconcile JSON output.
2. Writes a case-specific plan describing exactly which rows will change.
3. Gets approval from the incident lead (see V2-H.4.5 §3).
4. Executes the correction with idempotency guards and evidence.

No automated "repair" command exists in this phase. There is no
`repair` npm script. There is no admin API. There is no UI button.

## 12. Conditions required before resuming

Background processing may resume **only** when all of:

- Database restore passed H.4.4 validations.
- Migration ledger validation passed (12 rows, checksums match).
- RLS validation passed (see H.4.4 §14).
- Database integrity validation passed (`fk.enforced`, `invalid=0`).
- Worker and dispatcher are known stopped.
- Temporal is reachable enough to run the reconcile command.
- `npm run reconcile` produced `all_consistent: true`.
- Any required corrections completed and re-reconciliation passed.
- The incident lead's approval is recorded in the incident record
  (see `docs/database-incident-record-template.md`).

Then and only then may the operator:

1. Unset `TASK_RECOVERY_MODE` (or set it to `normal`).
2. Restart the worker under the normal deployment process.
3. Monitor for new `CONFLICT`, duplicate dispatch, or stale lease events.

**A database restore alone is never sufficient authorization to resume.**

## 13. Failure / abort paths

Stop and do not resume if:

- `npm run reconcile` reports any `CONFLICT`, `TEMPORAL_UNAVAILABLE`, or
  `INSUFFICIENT_EVIDENCE`.
- Reconcile exits with code `2`.
- Temporal is reachable but reports an unexpected status name.
- The incident lead has not approved resumption in writing.
- The reconcile output is stale (older than the last known incident
  action).

In these cases: keep `TASK_RECOVERY_MODE=paused`; preserve evidence;
escalate.

## 14. Production-specific commands that remain unresolved

The following are `PLACEHOLDER` — they depend on deployment choices not
made in this repository:

- How to set `TASK_RECOVERY_MODE` for the running worker.
- How to restart the worker.
- How to confirm the old worker process is fully stopped.
- How to observe worker logs in production.

These are the same `DECISION REQUIRED` items already listed in V2-H.4.5
§16.

## 15. H.4.4 restore prerequisites

Before running reconciliation, the H.4.4 restore procedure must have
completed successfully:

- `npm run restore` returned exit 0 with `restore_status: "ok"`.
- All 14 post-restore validation steps passed.
- The target is a validated disposable or newly promoted environment.

## 16. H.4.5 rollback/emergency references

Read `docs/database-rollback-runbook.md` first. This document is the
Temporal-specific companion. In particular:

- §12 of the rollback runbook is the authority on the Temporal
  boundary — this runbook is the operational procedure that implements
  it.
- §13 (decision matrix) points here for any incident involving the
  Temporal boundary.

## 17. Known limitations

- The reconcile command has not been exercised against a real Temporal
  cluster. Only mocked client behaviour and pure classification are
  covered by tests.
- The reconciliation `REVIEW_REQUIRED` bucket has no automated resolution
  path. Operators must decide on a per-record basis.
- A failed reconcile run does not roll back any partial state (there is
  no state to roll back; the command is read-only).
- Reconciliation cannot tell whether a workflow's **business output**
  was correct — only whether the state shapes match.

## 18. Boundaries with H.4.7 and H.4.8

- V2-H.4.7 (regional resilience) is separate. This runbook does not
  address cross-region failover or replication.
- V2-H.4.8 (restore drills and backup monitoring) is separate. This
  runbook is not a drill script. Do not treat a successful reconcile
  during a drill as evidence that production resumption is safe — the
  production deployment topology must be confirmed separately.
