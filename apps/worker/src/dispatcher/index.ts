import os from 'os';
import { setTimeout as delay } from 'timers/promises';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { createLogger } from '@agentic/observability';
import {
  claimPendingEvent,
  markOutboxDispatched,
  markOutboxFailed,
  findTaskByIdAdmin,
  transitionTaskToQueued,
  transitionTaskStatus,
  updateWorkflowRunAfterStart,
  updateWorkflowRunStatus,
  WorkflowRun,
} from '@agentic/database';
import type { OutboxEvent, Task } from '@agentic/database';
import { getTemporalClient } from '../temporalClient';
import { isRecoveryPaused } from '../recovery/mode';

const MAX_DISPATCH_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 2000;
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';

const WORKER_ID = `${process.pid}@${os.hostname()}`;

const logger = createLogger({ service: 'worker', component: 'dispatcher' });

/**
 * Phase 3.18: standardize worker logging through @agentic/observability.
 * Camel-case meta keys used at existing call sites are normalized to
 * snake_case to match the approved log shape. Arrays of strings are
 * joined so they survive the logger's '[array]' redaction.
 */
const FIELD_ALIASES: Record<string, string> = {
  taskId: 'task_id',
  organizationId: 'organization_id',
  workflowId: 'workflow_id',
  runId: 'run_id',
  eventId: 'event_id',
  activityId: 'activity_id',
  userId: 'user_id',
};

function log(level: 'info' | 'warn' | 'error', msg: string, meta: Record<string, unknown> = {}): void {
  const normalized: Record<string, unknown> = { workerId: WORKER_ID };
  for (const [k, v] of Object.entries(meta)) {
    const key = FIELD_ALIASES[k] ?? k;
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
      normalized[key] = (v as string[]).join(',');
    } else {
      normalized[key] = v;
    }
  }
  logger[level](msg, normalized);
}

function errorString(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isNonRetryable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: number }).code;
  // gRPC: INVALID_ARGUMENT=3, NOT_FOUND=5, PERMISSION_DENIED=7, UNAUTHENTICATED=16
  return code === 3 || code === 5 || code === 7 || code === 16;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // aborted
  }
}

export async function runDispatcher(signal: AbortSignal): Promise<void> {
  // V2-H.4.6 - recovery gate. When paused, do not claim or dispatch any
  // outbox event.
  if (isRecoveryPaused()) {
    log('warn', 'dispatcher suppressed: TASK_RECOVERY_MODE=paused');
    while (!signal.aborted) {
      await abortableSleep(POLL_INTERVAL_MS, signal);
    }
    log('info', 'dispatcher stopped (paused mode)');
    return;
  }

  log('info', 'dispatcher starting');
  while (!signal.aborted) {
    try {
      const event = await claimPendingEvent(WORKER_ID);
      if (!event) {
        await abortableSleep(POLL_INTERVAL_MS, signal);
        continue;
      }
      await processOutboxEvent(event, WORKER_ID);
    } catch (err) {
      log('error', 'dispatcher loop error', { error: errorString(err) });
      await abortableSleep(POLL_INTERVAL_MS, signal);
    }
  }
  log('info', 'dispatcher stopped');
}

async function safeTransitionToCancelled(
  taskId: string,
  orgId: string,
  expected: 'CREATED' | 'QUEUED'
): Promise<void> {
  try {
    const result = await transitionTaskStatus(taskId, orgId, expected, 'CANCELLED');
    if (!result) {
      log('info', 'cancellation cleanup: task already moved', { taskId, expected });
    } else {
      log('info', 'cancellation cleanup: task transitioned to CANCELLED', { taskId, expected });
    }
  } catch (err) {
    log('warn', 'cancellation cleanup failed', { taskId, expected, error: errorString(err) });
  }
}

export async function processOutboxEvent(event: OutboxEvent, workerId: string): Promise<void> {
  const { id: eventId, task_id: taskId, organization_id: orgId, attempts } = event;

  log('info', 'processing outbox event', { eventId, taskId, organizationId: orgId, attempts });

  // 1. Max attempts guard
  if (attempts >= MAX_DISPATCH_ATTEMPTS) {
    log('warn', 'max attempts reached', { eventId, taskId, attempts });
    const terminalized = await markOutboxFailed(eventId, workerId);
    if (terminalized) {
      await safeTransitionTaskFailed(taskId, orgId);
    }
    return;
  }

  // 2. Load task via trusted path
  const task = await findTaskByIdAdmin(taskId);
  if (!task) {
    log('warn', 'task not found for event', { eventId, taskId });
    await markOutboxDispatched(eventId, workerId);
    return;
  }

  // 3. Already terminal
  if (task.status === 'COMPLETED' || task.status === 'FAILED' || task.status === 'CANCELLED') {
    log('info', 'task already terminal, skipping dispatch', { eventId, taskId, status: task.status });
    await markOutboxDispatched(eventId, workerId);
    return;
  }

  // 4. Cancellation requested
  if (task.cancellation_requested) {
    log('info', 'cancellation requested, skipping dispatch', { eventId, taskId, status: task.status });
    if (task.status === 'CREATED' || task.status === 'QUEUED') {
      await safeTransitionToCancelled(taskId, orgId, task.status);
    }
    await markOutboxDispatched(eventId, workerId);
    return;
  }

  // 5. If CREATED, transition atomically to QUEUED
  if (task.status === 'CREATED') {
    const result = await transitionTaskToQueued(taskId, orgId);
    if (!result) {
      log('warn', 'task disappeared during transition', { eventId, taskId });
      await markOutboxDispatched(eventId, workerId);
      return;
    }
    if (!result.transitioned) {
      if (result.task.cancellation_requested || result.task.status === 'CANCELLED') {
        log('info', 'cancellation raced transition, skipping dispatch', { eventId, taskId });
        await markOutboxDispatched(eventId, workerId);
        return;
      }
      if (result.task.status !== 'QUEUED') {
        log('warn', 'unexpected state after transition', { eventId, taskId, status: result.task.status });
        await markOutboxDispatched(eventId, workerId);
        return;
      }
    }
  } else if (task.status === 'RUNNING') {
    log('info', 'task already running, treating as dispatched', { eventId, taskId });
    await markOutboxDispatched(eventId, workerId);
    return;
  } else if (task.status !== 'QUEUED') {
    log('warn', 'unexpected task status', { eventId, taskId, status: task.status });
    await markOutboxDispatched(eventId, workerId);
    return;
  }

  // 6. Final cancellation check before Temporal start
  const refreshed = await findTaskByIdAdmin(taskId);
  if (!refreshed) {
    await markOutboxDispatched(eventId, workerId);
    return;
  }
  if (refreshed.cancellation_requested) {
    log('info', 'cancellation set after queue, skipping Temporal', { eventId, taskId });
    await safeTransitionToCancelled(taskId, orgId, 'QUEUED');
    await markOutboxDispatched(eventId, workerId);
    return;
  }

  // 7. Start Temporal workflow (routing by workflow_kind)
  const workflowId = `task-${taskId}`;
  const temporalClient = getTemporalClient();

  // Phase 3.18: propagate requestId from task input into workflow input.
  // Missing requestId is permitted (older tasks); workflows treat it as
  // optional and simply pass undefined through.
  const inputRecord = refreshed.input as Record<string, unknown> | null;
  const requestId =
    inputRecord && typeof inputRecord.requestId === 'string'
      ? inputRecord.requestId
      : undefined;

  const commonContext = {
    taskId,
    organizationId: orgId,
    projectId: refreshed.project_id ?? undefined,
    userId: refreshed.created_by,
    requestId,
  };

  let workflowName: string;
  let workflowArgs: unknown[];

  if (refreshed.workflow_kind === 'research_company') {
    const companyName =
      inputRecord && typeof inputRecord.companyName === 'string'
        ? inputRecord.companyName
        : null;
    if (!companyName) {
      log('error', 'research_company task missing companyName in input', { eventId, taskId });
      const ok = await markOutboxFailed(eventId, workerId);
      if (ok) {
        await safeTransitionTaskFailed(taskId, orgId);
      }
      return;
    }
    workflowName = 'researchCompanyWorkflow';
    workflowArgs = [{ ...commonContext, companyName }];
  } else if ((refreshed.workflow_kind as string) === 'agent_orchestration') {
    const prompt =
      inputRecord && typeof inputRecord.prompt === 'string'
        ? inputRecord.prompt
        : null;
    if (!prompt) {
      log('error', 'agent_orchestration task missing prompt in input', { eventId, taskId });
      const ok = await markOutboxFailed(eventId, workerId);
      if (ok) {
        await safeTransitionTaskFailed(taskId, orgId);
      }
      return;
    }
    workflowName = 'agentOrchestrationWorkflow';
    workflowArgs = [{ ...commonContext, prompt }];
  } else {
    workflowName = 'pingWorkflow';
    workflowArgs = [commonContext];
  }

  try {
    const handle = await temporalClient.workflow.start(workflowName, {
      taskQueue: TASK_QUEUE,
      workflowId,
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
      args: workflowArgs,
    });

    log('info', 'workflow started', { eventId, taskId, workflowId, runId: handle.firstExecutionRunId });

    await updateWorkflowRunAfterStart(taskId, orgId, handle.firstExecutionRunId);

    const ok = await markOutboxDispatched(eventId, workerId);
    if (!ok) {
      log('warn', 'lease lost before dispatched write', { eventId, taskId });
    }
  } catch (err) {
    if (err instanceof WorkflowExecutionAlreadyStartedError) {
      log('info', 'workflow already exists, reconciling', { eventId, taskId, workflowId });
      await reconcileExistingWorkflow(taskId, orgId, workflowId, eventId, workerId);
      return;
    }

    if (isNonRetryable(err)) {
      log('error', 'non-retryable dispatch failure', { eventId, taskId, error: errorString(err) });
      const ok = await markOutboxFailed(eventId, workerId);
      if (ok) {
        await safeTransitionTaskFailed(taskId, orgId);
      }
      return;
    }

    // Retryable: leave DISPATCHING; lease expiry will reclaim
    log('warn', 'retryable dispatch failure, leaving for lease recovery', { eventId, taskId, error: errorString(err) });
  }
}

async function reconcileExistingWorkflow(
  taskId: string,
  orgId: string,
  workflowId: string,
  eventId: string,
  workerId: string
): Promise<void> {
  try {
    const temporalClient = getTemporalClient();
    const handle = temporalClient.workflow.getHandle(workflowId);
    const description = await handle.describe();

    const temporalStatus = description.status.name; // e.g. 'RUNNING', 'COMPLETED'

    if (temporalStatus === 'RUNNING') {
      await updateWorkflowRunAfterStart(taskId, orgId, description.runId);
    } else {
      const mapped: WorkflowRun['status'] =
        temporalStatus === 'COMPLETED' ? 'COMPLETED' :
        temporalStatus === 'FAILED' ? 'FAILED' :
        temporalStatus === 'CANCELLED' ? 'CANCELLED' :
        temporalStatus === 'TERMINATED' ? 'FAILED' :
        temporalStatus === 'TIMED_OUT' ? 'FAILED' :
        'RUNNING';
      await updateWorkflowRunStatus(taskId, orgId, mapped);
    }

    const ok = await markOutboxDispatched(eventId, workerId);
    if (!ok) {
      log('warn', 'lease lost after reconcile', { eventId, taskId });
    }
  } catch (err) {
    log('error', 'reconciliation failed, leaving outbox retryable', { eventId, taskId, error: errorString(err) });
    // Do NOT mark dispatched
  }
}

async function safeTransitionTaskFailed(taskId: string, orgId: string): Promise<void> {
  try {
    const task: Task | null = await findTaskByIdAdmin(taskId);
    if (!task) return;
    if (task.status === 'QUEUED') {
      await transitionTaskStatus(taskId, orgId, 'QUEUED', 'FAILED', 'dispatch failed');
    }
    // Do not touch CREATED, RUNNING (workflow owns terminal), or terminal states
  } catch (err) {
    log('error', 'failed to transition task to FAILED', { taskId, error: errorString(err) });
  }
}
