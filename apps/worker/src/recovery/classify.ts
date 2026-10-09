/**
 * V2-H.4.6 — pure classification of a single (task, workflow_run,
 * outbox_event, temporal) tuple.
 *
 * No I/O. No database. No Temporal. Every input is provided by the caller.
 * Default is always the more conservative classification when multiple
 * interpretations are possible.
 *
 * RULE ORDERING INVARIANT:
 *   Outbox-vs-Temporal contradictions are checked BEFORE generic
 *   task-projection staleness. A "task is behind the workflow" case is
 *   worth a REVIEW_REQUIRED; an "outbox thinks nothing was dispatched
 *   but Temporal has an execution" case is a CONFLICT and must win.
 *
 * Category definitions (see docs/temporal-outbox-recovery-runbook.md):
 *   CONSISTENT            — state combination matches a known-good pattern
 *   REVIEW_REQUIRED       — plausible but not proven; requires operator eyes
 *   CONFLICT              — states are provably incompatible
 *   TEMPORAL_UNAVAILABLE  — could not inspect Temporal (network/auth/timeout)
 *   INSUFFICIENT_EVIDENCE — cannot classify (missing IDs, malformed rows)
 */

import type { Classification, TemporalStatusName } from './types';

export interface TaskShape {
  status: 'CREATED' | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  cancellation_requested: boolean;
}

export interface WorkflowRunShape {
  status: 'DISPATCH_PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
}

export interface OutboxShape {
  status: 'PENDING' | 'DISPATCHING' | 'DISPATCHED' | 'FAILED';
}

export type TemporalObservation =
  | { kind: 'status'; name: TemporalStatusName }
  | { kind: 'not_found' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'missing_id' };

export interface ClassifyInput {
  task: TaskShape | null;
  workflow_run: WorkflowRunShape | null;
  outbox: OutboxShape | null;
  workflow_id: string | null;
  temporal: TemporalObservation;
}

export interface ClassifyResult {
  classification: Classification;
  reason: string;
}

const TERMINAL_TASK: ReadonlySet<string> = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const NON_TERMINAL_TASK: ReadonlySet<string> = new Set(['CREATED', 'QUEUED', 'RUNNING']);
const ACTIVE_TEMPORAL: ReadonlySet<string> = new Set(['RUNNING', 'PAUSED']);
const TERMINAL_TEMPORAL: ReadonlySet<string> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TERMINATED',
  'TIMED_OUT',
]);
const PRE_DISPATCH_TASK: ReadonlySet<string> = new Set(['CREATED', 'QUEUED']);

export function classifyRecord(input: ClassifyInput): ClassifyResult {
  const { task, workflow_run, outbox, workflow_id, temporal } = input;

  // 0. Preconditions — cannot classify without evidence.
  if (temporal.kind === 'unavailable') {
    return {
      classification: 'TEMPORAL_UNAVAILABLE',
      reason: 'temporal describe failed: ' + temporal.reason,
    };
  }
  if (temporal.kind === 'missing_id' || !workflow_id) {
    return {
      classification: 'INSUFFICIENT_EVIDENCE',
      reason: 'workflow_id is missing; cannot correlate with Temporal',
    };
  }

  // 1. Orphaned workflow_run (task row absent).
  if (!task) {
    return {
      classification: 'CONFLICT',
      reason: 'orphaned workflow_run: task row missing',
    };
  }

  // 2. Cancellation requested and workflow still active.
  if (
    task.cancellation_requested &&
    temporal.kind === 'status' &&
    ACTIVE_TEMPORAL.has(temporal.name)
  ) {
    return {
      classification: 'REVIEW_REQUIRED',
      reason: 'cancellation requested; workflow still active (outcome unknown)',
    };
  }

  // 3. Cancellation requested but workflow completed while task is non-terminal.
  if (
    task.cancellation_requested &&
    temporal.kind === 'status' &&
    temporal.name === 'COMPLETED' &&
    !TERMINAL_TASK.has(task.status)
  ) {
    return {
      classification: 'CONFLICT',
      reason: 'cancellation requested but workflow completed; task not converged',
    };
  }

  // 4. Outbox says "not yet dispatched" but Temporal has an execution.
  //    This is the single most important signal of a rewound outbox.
  //    Must be checked BEFORE any task-projection staleness rules.
  if (
    outbox &&
    (outbox.status === 'PENDING' || outbox.status === 'DISPATCHING') &&
    temporal.kind === 'status'
  ) {
    return {
      classification: 'CONFLICT',
      reason:
        'outbox ' +
        outbox.status +
        ' but Temporal execution exists (status=' +
        temporal.name +
        ')',
    };
  }

  // 5. Outbox FAILED but Temporal execution exists.
  if (outbox && outbox.status === 'FAILED' && temporal.kind === 'status') {
    return {
      classification: 'REVIEW_REQUIRED',
      reason: 'outbox FAILED but Temporal execution exists (' + temporal.name + ')',
    };
  }

  // 6. Task terminal but workflow still active.
  if (
    TERMINAL_TASK.has(task.status) &&
    temporal.kind === 'status' &&
    ACTIVE_TEMPORAL.has(temporal.name)
  ) {
    return {
      classification: 'CONFLICT',
      reason: 'task terminal but workflow still active',
    };
  }

  // 7. Workflow_run RUNNING but task terminal.
  if (
    workflow_run &&
    workflow_run.status === 'RUNNING' &&
    TERMINAL_TASK.has(task.status)
  ) {
    return {
      classification: 'CONFLICT',
      reason: 'workflow_run RUNNING but task terminal',
    };
  }

  // 8. Task terminal but no Temporal execution found (retention, wipe, etc.).
  if (TERMINAL_TASK.has(task.status) && temporal.kind === 'not_found') {
    return {
      classification: 'REVIEW_REQUIRED',
      reason: 'task terminal but no Temporal execution found',
    };
  }

  // 9. Workflow terminal but task still non-terminal (stale projection).
  if (
    temporal.kind === 'status' &&
    TERMINAL_TEMPORAL.has(temporal.name) &&
    NON_TERMINAL_TASK.has(task.status)
  ) {
    return {
      classification: 'REVIEW_REQUIRED',
      reason: 'workflow terminal but task still non-terminal (stale projection)',
    };
  }

  // 10. Workflow_run terminal but task still non-terminal.
  if (
    workflow_run &&
    (workflow_run.status === 'COMPLETED' ||
      workflow_run.status === 'FAILED' ||
      workflow_run.status === 'CANCELLED') &&
    NON_TERMINAL_TASK.has(task.status)
  ) {
    return {
      classification: 'REVIEW_REQUIRED',
      reason: 'workflow_run terminal but task non-terminal',
    };
  }

  // 11. Outbox PENDING/DISPATCHING and no Temporal execution.
  if (
    outbox &&
    (outbox.status === 'PENDING' || outbox.status === 'DISPATCHING') &&
    temporal.kind === 'not_found'
  ) {
    if (PRE_DISPATCH_TASK.has(task.status)) {
      return {
        classification: 'REVIEW_REQUIRED',
        reason:
          'outbox pending; no Temporal execution found; if pre-dispatch this is expected, ' +
          'if the DB was rewound after a successful dispatch this is a conflict — review required',
      };
    }
    return {
      classification: 'CONFLICT',
      reason: 'outbox pending but task is past QUEUED; dispatch state is suspect',
    };
  }

  // 12. Outbox DISPATCHED and no Temporal execution found.
  if (outbox && outbox.status === 'DISPATCHED' && temporal.kind === 'not_found') {
    return {
      classification: 'REVIEW_REQUIRED',
      reason: 'outbox DISPATCHED but no Temporal execution found',
    };
  }

  // 13. Outbox DISPATCHED and Temporal execution present.
  if (outbox && outbox.status === 'DISPATCHED' && temporal.kind === 'status') {
    return {
      classification: 'CONSISTENT',
      reason: 'outbox DISPATCHED; Temporal execution present (' + temporal.name + ')',
    };
  }

  // 14. Outbox FAILED and no Temporal execution.
  if (outbox && outbox.status === 'FAILED' && temporal.kind === 'not_found') {
    return {
      classification: 'CONSISTENT',
      reason: 'outbox FAILED; no Temporal execution',
    };
  }

  // 15. Fallthrough.
  return {
    classification: 'INSUFFICIENT_EVIDENCE',
    reason:
      'no classification rule matched (task=' +
      task.status +
      ' wr=' +
      (workflow_run?.status ?? 'null') +
      ' outbox=' +
      (outbox?.status ?? 'null') +
      ' temporal=' +
      (temporal.kind === 'status' ? temporal.name : temporal.kind) +
      ')',
  };
}
