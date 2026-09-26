import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import {
  transitionTaskStatus,
} from '@agentic/database';

export interface MarkTaskRunningInput {
  taskId: string;
  organizationId: string;
  expectedStatus: 'QUEUED';
}

export async function markTaskRunning(input: MarkTaskRunningInput): Promise<void> {
  await transitionTaskStatus(
    input.taskId,
    input.organizationId,
    input.expectedStatus,
    'RUNNING'
  );
}

export type PingTestMode =
  | { kind: 'failTransientOnFirstAttempt' }
  | { kind: 'failNonRetryable' }
  | { kind: 'failAlwaysRetryable' };

export async function ping(testMode?: PingTestMode): Promise<string> {
  if (testMode) {
    const attempt = Context.current().info.attempt;
    if (testMode.kind === 'failTransientOnFirstAttempt' && attempt === 1) {
      throw new Error('transient failure on attempt 1');
    }
    if (testMode.kind === 'failNonRetryable') {
      throw ApplicationFailure.nonRetryable('non-retryable ping failure');
    }
    if (testMode.kind === 'failAlwaysRetryable') {
      throw new Error(`always fail (attempt ${attempt})`);
    }
  }
  return 'pong';
}

export interface MarkTaskCompletedInput {
  taskId: string;
  organizationId: string;
  expectedStatus: 'RUNNING';
  output?: Record<string, unknown>;
  /**
   * Phase 3.18: correlation ID propagated from HTTP boundary through
   * workflow input. Forwarded to transitionTaskStatus so the
   * task.completed audit event carries the effective request ID.
   * Null / absent is permitted and results in request_id = NULL.
   */
  requestId?: string;
}

export async function markTaskCompleted(input: MarkTaskCompletedInput): Promise<void> {
  await transitionTaskStatus(
    input.taskId,
    input.organizationId,
    input.expectedStatus,
    'COMPLETED',
    undefined,
    input.output,
    { requestId: input.requestId }
  );
}

export interface MarkTaskFailedInput {
  taskId: string;
  organizationId: string;
  expectedStatus: 'RUNNING';
  errorMessage: string;
  /**
   * Phase 3.18: correlation ID propagated from HTTP boundary through
   * workflow input. Forwarded to transitionTaskStatus so the
   * task.failed audit event carries the effective request ID.
   * Null / absent is permitted and results in request_id = NULL.
   */
  requestId?: string;
}

export async function markTaskFailed(input: MarkTaskFailedInput): Promise<void> {
  await transitionTaskStatus(
    input.taskId,
    input.organizationId,
    input.expectedStatus,
    'FAILED',
    input.errorMessage,
    undefined,
    { requestId: input.requestId }
  );
}
