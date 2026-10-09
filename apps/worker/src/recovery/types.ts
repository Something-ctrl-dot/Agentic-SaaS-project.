/**
 * V2-H.4.6 — Temporal / outbox recovery safety types.
 * No implementation logic; types only.
 */

export type RecoveryMode = 'normal' | 'paused';

export type Classification =
  | 'CONSISTENT'
  | 'REVIEW_REQUIRED'
  | 'CONFLICT'
  | 'TEMPORAL_UNAVAILABLE'
  | 'INSUFFICIENT_EVIDENCE';

export type TemporalStatusName =
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TERMINATED'
  | 'TIMED_OUT';

export interface ReconciliationEntry {
  task_id: string;
  organization_id: string;
  workflow_run_id: string | null;
  outbox_event_id: string | null;
  workflow_id: string | null;
  task_status: string | null;
  task_cancellation_requested: boolean | null;
  workflow_run_status: string | null;
  outbox_status: string | null;
  temporal_status: TemporalStatusName | null;
  classification: Classification;
  reason: string;
}

export interface ReconciliationTotals {
  total: number;
  CONSISTENT: number;
  REVIEW_REQUIRED: number;
  CONFLICT: number;
  TEMPORAL_UNAVAILABLE: number;
  INSUFFICIENT_EVIDENCE: number;
}

export interface ReconciliationReport {
  schema_version: 1;
  generated_at: string;
  temporal_reachable: boolean;
  totals: ReconciliationTotals;
  all_consistent: boolean;
  entries: ReconciliationEntry[];
}

/**
 * Narrow interface for the Temporal side. Any object that exposes
 * `workflow.getHandle(id).describe()` satisfies it. Real production uses
 * @temporalio/client; tests inject a fake.
 */
export interface TemporalHandleLike {
  describe(): Promise<{ status: { name: string }; runId: string }>;
}

export interface TemporalClientLike {
  workflow: {
    getHandle(workflowId: string): TemporalHandleLike;
  };
}
