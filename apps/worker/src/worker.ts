import { Worker, NativeConnection } from '@temporalio/worker';
import { pingWorkflow } from './workflows/pingWorkflow';
import * as taskActivities from './activities/taskActivities';

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';

async function main(): Promise<void> {
  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });

  const worker = await Worker.create({
    connection,
    namespace: 'default',
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./workflows/pingWorkflow'),
    activities: taskActivities,
  });

  console.log(`Worker ready: address=${TEMPORAL_ADDRESS} taskQueue=${TASK_QUEUE}`);

  await worker.run();
}

main().catch((err) => {
  console.error('Worker failed to start:', err);
  process.exit(1);
});
