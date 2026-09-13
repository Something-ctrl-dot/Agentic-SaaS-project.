/**
 * Test-only entry point: starts the Temporal Worker WITHOUT the dispatcher.
 * Used by race tests that invoke processOutboxEvent directly.
 */

import { Worker, NativeConnection } from '@temporalio/worker';
import * as taskActivities from '../activities/taskActivities';

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';

async function main() {
  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });
  const worker = await Worker.create({
    connection,
    namespace: 'default',
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('../workflows/pingWorkflow'),
    activities: taskActivities,
  });
  console.log(`Worker-only ready: address=${TEMPORAL_ADDRESS} taskQueue=${TASK_QUEUE}`);
  await worker.run();
}

main().catch((err) => {
  console.error('Worker-only failed:', err);
  process.exit(1);
});
