/**
 * V2-H.4.6 — read-only reconciliation.
 *
 * Zero writes: no INSERT, UPDATE, DELETE, DDL, or Temporal cancellation.
 * The only Temporal call is `workflow.getHandle(id).describe()` per row.
 *
 * The Temporal client is injected to keep the module testable and to
 * guarantee that no live server is required to run the reconciliation.
 */

import { Pool } from 'pg';
import type {
  ReconciliationEntry,
  ReconciliationReport,
  ReconciliationTotals,
  TemporalClientLike,
  TemporalStatusName,
} from './types';
import {
  classifyRecord,
  type ClassifyInput,
  type OutboxShape,
  type TaskShape,
  type TemporalObservation,
  type WorkflowRunShape,
} from './classify';

const EXPECTED_TEMPORAL_STATUSES = new Set<string>([
  'RUNNING',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TERMINATED',
  'TIMED_OUT',
]);

function grpcCode(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const c = (err as { code?: unknown }).code;
    return typeof c === 'number' ? c : undefined;
  }
  return undefined;
}

function errorString(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reuse the same NOT_FOUND detection the cancellation reconciler uses
 * so classification is consistent across components.
 */
export function isTemporalNotFound(err: unknown): boolean {
  const code = grpcCode(err);
  if (code === 5) return true;
  const message = errorString(err);
  return (
    /no rows in result set/i.test(message) ||
    /workflow not found/i.test(message) ||
    /not found/i.test(message)
  );
}

interface Row {
  task_id: string;
  organization_id: string;
  workflow_run_id: string | null;
  workflow_run_status: string | null;
  task_status: string | null;
  task_cancellation_requested: boolean | null;
  workflow_id: string | null;
  outbox_event_id: string | null;
  outbox_status: string | null;
}

const ROWS_SQL = `
  SELECT
    wr.task_id                            AS task_id,
    wr.organization_id                    AS organization_id,
    wr.id                                 AS workflow_run_id,
    wr.status                             AS workflow_run_status,
    t.status                              AS task_status,
    t.cancellation_requested              AS task_cancellation_requested,
    wr.temporal_workflow_id               AS workflow_id,
    ob.id                                 AS outbox_event_id,
    ob.status                             AS outbox_status
  FROM app.workflow_runs wr
  LEFT JOIN app.tasks t        ON t.id = wr.task_id
  LEFT JOIN app.outbox_events ob ON ob.task_id = wr.task_id
  ORDER BY wr.created_at ASC
`;

export interface InspectOptions {
  pool: Pool;
  temporal: TemporalClientLike;
}

export async function inspectTemporal(
  temporal: TemporalClientLike,
  workflowId: string | null
): Promise<TemporalObservation> {
  if (!workflowId) return { kind: 'missing_id' };
  try {
    const handle = temporal.workflow.getHandle(workflowId);
    const desc = await handle.describe();
    const name = desc.status.name;
    if (!EXPECTED_TEMPORAL_STATUSES.has(name)) {
      return { kind: 'unavailable', reason: 'unexpected temporal status: ' + name };
    }
    return { kind: 'status', name: name as TemporalStatusName };
  } catch (err) {
    if (isTemporalNotFound(err)) return { kind: 'not_found' };
    return { kind: 'unavailable', reason: errorString(err) };
  }
}

export async function reconcile(opts: InspectOptions): Promise<ReconciliationReport> {
  const rows = (await opts.pool.query<Row>(ROWS_SQL)).rows;

  let temporalReachable = true;
  const entries: ReconciliationEntry[] = [];

  for (const row of rows) {
    const temporal = await inspectTemporal(opts.temporal, row.workflow_id);
    if (temporal.kind === 'unavailable') temporalReachable = false;

    const task: TaskShape | null =
      row.task_status !== null
        ? {
            status: row.task_status as TaskShape['status'],
            cancellation_requested: row.task_cancellation_requested === true,
          }
        : null;
    const workflow_run: WorkflowRunShape | null =
      row.workflow_run_status !== null
        ? { status: row.workflow_run_status as WorkflowRunShape['status'] }
        : null;
    const outbox: OutboxShape | null =
      row.outbox_status !== null
        ? { status: row.outbox_status as OutboxShape['status'] }
        : null;

    const input: ClassifyInput = {
      task,
      workflow_run,
      outbox,
      workflow_id: row.workflow_id,
      temporal,
    };
    const { classification, reason } = classifyRecord(input);

    entries.push({
      task_id: row.task_id,
      organization_id: row.organization_id,
      workflow_run_id: row.workflow_run_id,
      outbox_event_id: row.outbox_event_id,
      workflow_id: row.workflow_id,
      task_status: row.task_status,
      task_cancellation_requested: row.task_cancellation_requested,
      workflow_run_status: row.workflow_run_status,
      outbox_status: row.outbox_status,
      temporal_status: temporal.kind === 'status' ? temporal.name : null,
      classification,
      reason,
    });
  }

  const totals: ReconciliationTotals = {
    total: entries.length,
    CONSISTENT: 0,
    REVIEW_REQUIRED: 0,
    CONFLICT: 0,
    TEMPORAL_UNAVAILABLE: 0,
    INSUFFICIENT_EVIDENCE: 0,
  };
  for (const e of entries) totals[e.classification] += 1;

  const all_consistent =
    entries.length > 0 &&
    totals.CONSISTENT === entries.length &&
    temporalReachable;

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    temporal_reachable: temporalReachable,
    totals,
    all_consistent,
    entries,
  };
}
