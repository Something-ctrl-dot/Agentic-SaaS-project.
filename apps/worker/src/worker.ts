import { Worker, NativeConnection } from '@temporalio/worker';
import { pingWorkflow } from './workflows/pingWorkflow';
import * as taskActivities from './activities/taskActivities';
import { extractClaimsActivity } from './activities/extractClaimsActivity';
import { synthesizeBriefActivity } from './activities/synthesizeBriefActivity';
import { verifyBriefActivity } from './activities/verifyBriefActivity';
import { webSearchActivity } from './activities/webSearchActivity';
import { fetchPageActivity } from './activities/fetchPageActivity';
import { runDispatcher } from './dispatcher';
import { runLeaseRecovery } from './dispatcher/leaseRecovery';
import { runCancellationReconciler } from './dispatcher/cancellationReconciler';
import { closeTemporalClient } from './temporalClient';

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';

/**
 * Phase 3.17: bounded worker activity/workflow concurrency.
 *
 * The Temporal SDK's default maxConcurrentActivityTaskExecutions is 100,
 * which is far above what the underlying BrowserPool (maxConcurrent=2)
 * and LLM path can absorb. These caps reduce fan-out and let the durable
 * task queue act as a natural backpressure layer.
 *
 * All three are env-configurable. Invalid / non-positive values fall back
 * to the defaults below.
 */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

const MAX_CONCURRENT_ACTIVITIES = positiveIntEnv('TEMPORAL_MAX_CONCURRENT_ACTIVITIES', 8);
const MAX_CONCURRENT_WORKFLOW_TASKS = positiveIntEnv('TEMPORAL_MAX_CONCURRENT_WORKFLOW_TASKS', 8);
const MAX_CONCURRENT_ACTIVITY_POLLS = positiveIntEnv('TEMPORAL_MAX_CONCURRENT_ACTIVITY_POLLS', 2);

async function main(): Promise<void> {
  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });

  const worker = await Worker.create({
    connection,
    namespace: 'default',
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./workflows'),
    activities: { ...taskActivities, extractClaimsActivity, synthesizeBriefActivity, verifyBriefActivity, webSearchActivity, fetchPageActivity },
    maxConcurrentActivityTaskExecutions: MAX_CONCURRENT_ACTIVITIES,
    maxConcurrentWorkflowTaskExecutions: MAX_CONCURRENT_WORKFLOW_TASKS,
    maxConcurrentActivityTaskPolls: MAX_CONCURRENT_ACTIVITY_POLLS,
  });

  console.log(
    'Worker concurrency: activities=' + MAX_CONCURRENT_ACTIVITIES +
    ' workflowTasks=' + MAX_CONCURRENT_WORKFLOW_TASKS +
    ' activityPolls=' + MAX_CONCURRENT_ACTIVITY_POLLS
  );

  const abortController = new AbortController();

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`Received ${signal}, shutting down...`);
    abortController.abort();
    worker.shutdown();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  console.log(`Worker ready: address=${TEMPORAL_ADDRESS} taskQueue=${TASK_QUEUE}`);

  await Promise.all([
    worker.run(),
    runDispatcher(abortController.signal),
    runLeaseRecovery(abortController.signal),
    runCancellationReconciler(abortController.signal),
  ]);

  await closeTemporalClient();
}

main().catch((err) => {
  console.error('Worker failed to start:', err);
  process.exit(1);
});
