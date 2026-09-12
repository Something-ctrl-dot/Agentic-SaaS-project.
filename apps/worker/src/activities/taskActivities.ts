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
}

export async function markTaskCompleted(input: MarkTaskCompletedInput): Promise<void> {
  await transitionTaskStatus(
    input.taskId,
    input.organizationId,
    input.expectedStatus,
    'COMPLETED',
    undefined,
    input.output
  );
}

export interface MarkTaskFailedInput {
  taskId: string;
  organizationId: string;
  expectedStatus: 'RUNNING';
  errorMessage: string;
}

export async function markTaskFailed(input: MarkTaskFailedInput): Promise<void> {
  await transitionTaskStatus(
    input.taskId,
    input.organizationId,
    input.expectedStatus,
    'FAILED',
    input.errorMessage
  );
}
