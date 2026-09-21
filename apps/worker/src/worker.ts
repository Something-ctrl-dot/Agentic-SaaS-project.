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

async function main(): Promise<void> {
  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });

  const worker = await Worker.create({
    connection,
    namespace: 'default',
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./workflows'),
    activities: { ...taskActivities, extractClaimsActivity, synthesizeBriefActivity, verifyBriefActivity, webSearchActivity, fetchPageActivity },
  });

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
