import { proxyActivities, sleep, isCancellation } from '@temporalio/workflow';
import type * as activities from '../activities/taskActivities';
import type { PingTestMode } from '../activities/taskActivities';

const { markTaskRunning, ping, markTaskCompleted, markTaskFailed } = proxyActivities<typeof activities>({
  startToCloseTimeout: '30 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '1 second',
    maximumInterval: '10 seconds',
    backoffCoefficient: 2,
  },
});

export interface PingWorkflowInput {
  taskId: string;
  organizationId: string;
  projectId?: string;
  userId: string;
  testMode?: PingTestMode;
  cancelTestSleepSeconds?: number;
}

export interface PingWorkflowOutput {
  result: string;
  taskId: string;
}

function extractErrorMessage(err: unknown): string {
  if (!err || typeof err !== 'object') return 'Unknown error';
  const e = err as { message?: string; cause?: unknown };
  if (e.cause) {
    const nested = extractErrorMessage(e.cause);
    if (nested && nested !== 'Unknown error') return nested;
  }
  return e.message || 'Unknown error';
}

export async function pingWorkflow(input: PingWorkflowInput): Promise<PingWorkflowOutput> {
  await markTaskRunning({
    taskId: input.taskId,
    organizationId: input.organizationId,
    expectedStatus: 'QUEUED',
  });

  try {
    if (input.cancelTestSleepSeconds) {
      await sleep(input.cancelTestSleepSeconds * 1000);
    }

    const result = await ping(input.testMode);

    await markTaskCompleted({
      taskId: input.taskId,
      organizationId: input.organizationId,
      expectedStatus: 'RUNNING',
      output: { result },
    });

    return { result, taskId: input.taskId };
  } catch (err) {
    if (isCancellation(err)) {
      // Do not mark task FAILED on cancellation — leave to future reconciler
      throw err;
    }

    const errorMessage = extractErrorMessage(err);
    try {
      await markTaskFailed({
        taskId: input.taskId,
        organizationId: input.organizationId,
        expectedStatus: 'RUNNING',
        errorMessage,
      });
    } catch {
      // Ignore failure-marking errors — preserve the original workflow failure
    }
    throw err;
  }
}
