import { setTimeout as delay } from 'timers/promises';
import { createLogger } from '@agentic/observability';
import {
  findCancellationCandidates,
  findStaleWorkflowCandidates,
  transitionTaskStatus,
  updateWorkflowRunStatus,
  type CancellationCandidate,
} from '@agentic/database';
import { getTemporalClient } from '../temporalClient';
import { isRecoveryPaused } from '../recovery/mode';

const POLL_INTERVAL_MS = 5000;
const BATCH_LIMIT = 50;

type ReconcileOutcome =
  | 'requested'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'not_found'
  | 'unavailable'
  | 'noop';

const logger = createLogger({ service: 'worker', component: 'cancellationReconciler' });

function log(level: 'info' | 'warn' | 'error', msg: string, meta: Record<string, unknown> = {}): void {
  logger[level](msg, meta);
}

function errorString(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function grpcCode(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const c = (err as { code?: unknown }).code;
    return typeof c === 'number' ? c : undefined;
  }
  return undefined;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // aborted
  }
}

export async function processCancellationCandidate(
  candidate: CancellationCandidate
): Promise<ReconcileOutcome> {
  const { task_id, organization_id, temporal_workflow_id } = candidate;

  let description;
  try {
    const client = getTemporalClient();
    const handle = client.workflow.getHandle(temporal_workflow_id);
    description = await handle.describe();
  } catch (err) {
    const code = grpcCode(err);
    const message = errorString(err);
    const isNotFound =
      code === 5 ||
      /no rows in result set/i.test(message) ||
      /workflow not found/i.test(message) ||
      /not found/i.test(message);
    if (isNotFound) {
      log('warn', 'workflow not found for cancellation candidate; leaving for retry', {
        taskId: task_id,
        workflowId: temporal_workflow_id,
      });
      return 'not_found';
    }
    log('warn', 'temporal describe failed; will retry', {
      taskId: task_id,
      workflowId: temporal_workflow_id,
      code,
      error: message,
    });
    return 'unavailable';
  }

  const status = description.status.name;

  if (status === 'RUNNING' || status === 'PAUSED') {
    try {
      const client = getTemporalClient();
      const handle = client.workflow.getHandle(temporal_workflow_id);
      await handle.cancel();
      log('info', 'temporal cancellation requested', {
        taskId: task_id,
        workflowId: temporal_workflow_id,
      });
      return 'requested';
    } catch (err) {
      log('warn', 'cancel request failed; will retry', {
        taskId: task_id,
        workflowId: temporal_workflow_id,
        error: errorString(err),
      });
      return 'unavailable';
    }
  }

  if (status === 'CANCELLED') {
    await transitionTaskStatus(task_id, organization_id, 'RUNNING', 'CANCELLED');
    await updateWorkflowRunStatus(task_id, organization_id, 'CANCELLED');
    log('info', 'task converged to CANCELLED', {
      taskId: task_id,
      workflowId: temporal_workflow_id,
    });
    return 'cancelled';
  }

  if (status === 'COMPLETED') {
    await transitionTaskStatus(task_id, organization_id, 'RUNNING', 'COMPLETED');
    await updateWorkflowRunStatus(task_id, organization_id, 'COMPLETED');
    log('info', 'task converged to COMPLETED (success wins over cancellation)', {
      taskId: task_id,
      workflowId: temporal_workflow_id,
    });
    return 'completed';
  }

  if (status === 'FAILED' || status === 'TIMED_OUT' || status === 'TERMINATED') {
    const reason = `temporal workflow ended with status=${status}`;
    await transitionTaskStatus(task_id, organization_id, 'RUNNING', 'FAILED', reason);
    await updateWorkflowRunStatus(task_id, organization_id, 'FAILED', reason);
    log('info', 'task converged to FAILED', {
      taskId: task_id,
      temporalStatus: status,
      workflowId: temporal_workflow_id,
    });
    return 'failed';
  }

  log('info', 'unhandled temporal status; no-op', {
    taskId: task_id,
    temporalStatus: status,
  });
  return 'noop';
}

/**
 * Phase 3.13: lifecycle convergence processor.
 *
 * For a workflow_run that is still marked RUNNING in the database, describe
 * the Temporal workflow and, if it has reached a terminal state, converge
 * BOTH the task and the workflow_run to the same terminal status.
 *
 * This handles the case where the workflow ended (success or failure) but
 * only the task projection was updated — the workflow_run was left as
 * RUNNING. The cancellation path is unchanged and separate.
 */
export async function processStaleWorkflowCandidate(
  candidate: CancellationCandidate
): Promise<ReconcileOutcome> {
  const { task_id, organization_id, temporal_workflow_id } = candidate;

  let description;
  try {
    const client = getTemporalClient();
    const handle = client.workflow.getHandle(temporal_workflow_id);
    description = await handle.describe();
  } catch (err) {
    const code = grpcCode(err);
    const message = errorString(err);
    const isNotFound =
      code === 5 ||
      /no rows in result set/i.test(message) ||
      /workflow not found/i.test(message) ||
      /not found/i.test(message);
    if (isNotFound) {
      log('warn', 'workflow not found for stale candidate; leaving for retry', {
        taskId: task_id,
        workflowId: temporal_workflow_id,
      });
      return 'not_found';
    }
    log('warn', 'temporal describe failed for stale candidate; will retry', {
      taskId: task_id,
      workflowId: temporal_workflow_id,
      code,
      error: message,
    });
    return 'unavailable';
  }

  const status = description.status.name;

  if (status === 'RUNNING' || status === 'PAUSED') {
    // Workflow is legitimately still active; nothing to converge yet.
    return 'noop';
  }

  // Task CAS is intentionally 'RUNNING' -> terminal. If the task has already
  // been moved to a terminal state (e.g., markTaskFailed succeeded), the CAS
  // returns null and does not disturb it. The workflow_run update is
  // idempotent.
  if (status === 'COMPLETED') {
    await transitionTaskStatus(task_id, organization_id, 'RUNNING', 'COMPLETED');
    await updateWorkflowRunStatus(task_id, organization_id, 'COMPLETED');
    log('info', 'workflow_run converged to COMPLETED', {
      taskId: task_id,
      workflowId: temporal_workflow_id,
    });
    return 'completed';
  }

  if (status === 'CANCELLED') {
    await transitionTaskStatus(task_id, organization_id, 'RUNNING', 'CANCELLED');
    await updateWorkflowRunStatus(task_id, organization_id, 'CANCELLED');
    log('info', 'workflow_run converged to CANCELLED', {
      taskId: task_id,
      workflowId: temporal_workflow_id,
    });
    return 'cancelled';
  }

  if (status === 'FAILED' || status === 'TIMED_OUT' || status === 'TERMINATED') {
    const reason = `temporal workflow ended with status=${status}`;
    await transitionTaskStatus(task_id, organization_id, 'RUNNING', 'FAILED', reason);
    await updateWorkflowRunStatus(task_id, organization_id, 'FAILED', reason);
    log('info', 'workflow_run converged to FAILED', {
      taskId: task_id,
      temporalStatus: status,
      workflowId: temporal_workflow_id,
    });
    return 'failed';
  }

  log('info', 'unhandled temporal status for stale candidate; no-op', {
    taskId: task_id,
    temporalStatus: status,
  });
  return 'noop';
}

export async function runCancellationReconciler(signal: AbortSignal): Promise<void> {
  // V2-H.4.6 - recovery gate.
  if (isRecoveryPaused()) {
    log('warn', 'cancellation reconciler suppressed: TASK_RECOVERY_MODE=paused');
    while (!signal.aborted) {
      await abortableSleep(POLL_INTERVAL_MS, signal);
    }
    log('info', 'cancellation reconciler stopped (paused mode)');
    return;
  }

  log('info', 'cancellation reconciler starting');
  while (!signal.aborted) {
    try {
      const candidates = await findCancellationCandidates(BATCH_LIMIT);
      if (candidates.length > 0) {
        log('info', 'processing cancellation candidates', { count: candidates.length });
        for (const c of candidates) {
          if (signal.aborted) break;
          try {
            await processCancellationCandidate(c);
          } catch (err) {
            log('error', 'candidate processing error', {
              taskId: c.task_id,
              error: errorString(err),
            });
          }
        }
      }

      const staleCandidates = await findStaleWorkflowCandidates(BATCH_LIMIT);
      if (staleCandidates.length > 0) {
        log('info', 'processing stale workflow candidates', { count: staleCandidates.length });
        for (const c of staleCandidates) {
          if (signal.aborted) break;
          try {
            await processStaleWorkflowCandidate(c);
          } catch (err) {
            log('error', 'stale candidate processing error', {
              taskId: c.task_id,
              error: errorString(err),
            });
          }
        }
      }
    } catch (err) {
      log('error', 'reconciler loop error', { error: errorString(err) });
    }
    await abortableSleep(POLL_INTERVAL_MS, signal);
  }
  log('info', 'cancellation reconciler stopped');
}
