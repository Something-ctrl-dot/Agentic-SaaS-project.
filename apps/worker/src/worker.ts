import { Worker, NativeConnection } from '@temporalio/worker';
import { createLogger } from '@agentic/observability';
import { pool as appPool, dispatcherPool } from '@agentic/database';
import * as taskActivities from './activities/taskActivities';
import { extractClaimsActivity } from './activities/extractClaimsActivity';
import { synthesizeBriefActivity } from './activities/synthesizeBriefActivity';
import { verifyBriefActivity } from './activities/verifyBriefActivity';
import { webSearchActivity } from './activities/webSearchActivity';
import { fetchPageActivity } from './activities/fetchPageActivity';
import { qualifyLeadActivity } from './activities/qualifyLeadActivity';
import { createAccountActivity } from './activities/createAccountActivity';
import { createLeadActivity } from './activities/createLeadActivity';
import { createAgentTaskActivity, updateAgentTaskStateActivity } from './activities/agentTaskActivities';
import { retrieveProductChunksActivity } from './activities/retrieveProductChunksActivity';
import { assessProductFitActivity } from './activities/assessProductFitActivity';
import { draftOutreachActivity } from './activities/draftOutreachActivity';
import { runDispatcher } from './dispatcher';
import { runLeaseRecovery } from './dispatcher/leaseRecovery';
import { runCancellationReconciler } from './dispatcher/cancellationReconciler';
import { closeTemporalClient } from './temporalClient';
import { validateWorkerStartupEnv } from './env';
import { isRecoveryPaused } from './recovery/mode';

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';

/**
 * Phase 3.19 Increment 2B: hardcoded shutdown timeout. Configurable
 * override (WORKER_SHUTDOWN_TIMEOUT_MS) is deferred to a later increment.
 */
const SHUTDOWN_TIMEOUT_MS = 30000;

const logger = createLogger({ service: 'worker', component: 'lifecycle' });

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

type Phase = 'BOOTING' | 'RUNNING' | 'SHUTTING_DOWN' | 'SETTLED';

interface ComponentSummary {
  component: string;
  status: 'fulfilled' | 'rejected';
  error_class?: string;
}

/**
 * Phase 3.19 Increment 2C-1: narrow lifecycle override seam for tests.
 *
 * Production invokes main() with no argument; every override defaults to
 * the real component. Tests import main and pass one or more overrides
 * to deterministically exercise the fatal and double-signal paths.
 * Not a general DI container — exactly the four long-running components.
 */
export interface LifecycleOverrides {
  workerRun?: () => Promise<void>;
  runDispatcher?: (signal: AbortSignal) => Promise<void>;
  runLeaseRecovery?: (signal: AbortSignal) => Promise<void>;
  runCancellationReconciler?: (signal: AbortSignal) => Promise<void>;
}

const COMPONENT_NAMES: string[] = [
  'worker.run',
  'dispatcher',
  'leaseRecovery',
  'cancellationReconciler',
];

export async function main(overrides: LifecycleOverrides = {}): Promise<void> {
  validateWorkerStartupEnv();

  // V2-H.4.6 - recovery gate. When paused, do not connect Temporal and
  // do not start any long-running component. Wait for a shutdown signal,
  // then exit cleanly so a supervisor does not restart-loop.
  if (isRecoveryPaused()) {
    logger.warn('TASK_RECOVERY_MODE=paused - worker startup suppressed', {
      gate: 'recovery',
      mode: 'paused',
    });
    await new Promise<void>((resolve) => {
      const onSignal = () => resolve();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
    });
    logger.info('worker exiting cleanly from paused startup');
    return;
  }

  let phase: Phase = 'BOOTING';
  const abortController = new AbortController();
  let shutdownTimeoutHandle: NodeJS.Timeout | null = null;
  let fatalRecorded = false;
  let fatalComponent: string | null = null;
  let fatalErrorClass: string | null = null;

  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });

  const worker = await Worker.create({
    connection,
    namespace: 'default',
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./workflows'),
    activities: {
      ...taskActivities,
      extractClaimsActivity,
      synthesizeBriefActivity,
      verifyBriefActivity,
      webSearchActivity,
      fetchPageActivity,
      qualifyLeadActivity,
      createAccountActivity,
      createLeadActivity,
      createAgentTaskActivity,
      updateAgentTaskStateActivity,
      retrieveProductChunksActivity,
      assessProductFitActivity,
      draftOutreachActivity,
    },
    maxConcurrentActivityTaskExecutions: MAX_CONCURRENT_ACTIVITIES,
    maxConcurrentWorkflowTaskExecutions: MAX_CONCURRENT_WORKFLOW_TASKS,
    maxConcurrentActivityTaskPolls: MAX_CONCURRENT_ACTIVITY_POLLS,
  });

  console.log(
    'Worker concurrency: activities=' + MAX_CONCURRENT_ACTIVITIES +
    ' workflowTasks=' + MAX_CONCURRENT_WORKFLOW_TASKS +
    ' activityPolls=' + MAX_CONCURRENT_ACTIVITY_POLLS
  );

  /**
   * Idempotent shutdown initiation. Primary guard is `phase`. Repeated
   * signals during SHUTTING_DOWN or after SETTLED are silently no-ops
   * (with a structured info log).
   */
  const initiateShutdown = (reason: string, signal?: string): void => {
    if (phase === 'SHUTTING_DOWN' || phase === 'SETTLED') {
      logger.info('shutdown already in progress', { signal: signal ?? null });
      return;
    }
    phase = 'SHUTTING_DOWN';
    logger.info('worker shutdown initiated', {
      signal: signal ?? null,
      reason,
    });

    // Tell auxiliary loops to exit.
    abortController.abort();

    // Request Temporal worker shutdown exactly once. Guard with the
    // SDK's public getState() so a stale signal never triggers a
    // second shutdown call.
    try {
      if (worker.getState() === 'RUNNING') {
        worker.shutdown();
      }
    } catch (err) {
      logger.warn('worker.shutdown call failed', {
        error_class: err instanceof Error ? err.name : 'Unknown',
      });
    }

    // Arm the shutdown timeout once.
    if (shutdownTimeoutHandle === null) {
      shutdownTimeoutHandle = setTimeout(() => {
        if (phase !== 'SHUTTING_DOWN') return;
        logger.error('worker shutdown timeout', { timeout_ms: SHUTDOWN_TIMEOUT_MS });
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
    }
  };

  process.on('SIGINT', () => initiateShutdown('signal', 'SIGINT'));
  process.on('SIGTERM', () => initiateShutdown('signal', 'SIGTERM'));

  phase = 'RUNNING';
  console.log(`Worker ready: address=${TEMPORAL_ADDRESS} taskQueue=${TASK_QUEUE}`);

  // Start the four long-running components.
  // Fatal-error record: first-wins. Records the first component to fail
  // unexpectedly so exit classification is deterministic even if multiple
  // components reject concurrently.
  const recordFatal = (component: string, err: unknown): void => {
    if (fatalRecorded) return;
    fatalRecorded = true;
    fatalComponent = component;
    fatalErrorClass = err instanceof Error ? err.name : 'Unknown';
    logger.error('fatal component failure', {
      component,
      error_class: fatalErrorClass,
    });
  };

  // Wrap each long-running component so an unexpected rejection both
  // (a) records the first fatal cause and (b) triggers the shutdown
  // convergence path (abort auxiliary loops + request Temporal shutdown
  // if still RUNNING). The rejection is re-thrown so Promise.allSettled
  // still observes it as rejected — no swallowing.
  const attachFatal = <T>(component: string, p: Promise<T>): Promise<T> =>
    p.catch((err: unknown) => {
      recordFatal(component, err);
      if (phase === 'RUNNING') {
        initiateShutdown(component + '-fatal');
      }
      throw err;
    });

  const workerRunFn = overrides.workerRun ?? (() => worker.run());
  const dispatcherFn = overrides.runDispatcher ?? runDispatcher;
  const leaseRecoveryFn = overrides.runLeaseRecovery ?? runLeaseRecovery;
  const cancellationFn = overrides.runCancellationReconciler ?? runCancellationReconciler;

  const workerRunPromise = attachFatal('worker.run', workerRunFn());
  const dispatcherPromise = attachFatal('dispatcher', dispatcherFn(abortController.signal));
  const leaseRecoveryPromise = attachFatal('leaseRecovery', leaseRecoveryFn(abortController.signal));
  const cancellationPromise = attachFatal('cancellationReconciler', cancellationFn(abortController.signal));

  const results = await Promise.allSettled([
    workerRunPromise,
    dispatcherPromise,
    leaseRecoveryPromise,
    cancellationPromise,
  ]);

  const summaries: ComponentSummary[] = results.map((r, i) => {
    if (r.status === 'fulfilled') {
      return { component: COMPONENT_NAMES[i], status: 'fulfilled' };
    }
    const errClass = r.reason instanceof Error ? r.reason.name : 'Unknown';
    return { component: COMPONENT_NAMES[i], status: 'rejected', error_class: errClass };
  });

  logger.info('all components settled', {
    summary: summaries.map((s) => `${s.component}:${s.status}`).join(','),
  });

  // Transition to SETTLED before any cleanup that the timeout should not
  // interrupt.
  phase = 'SETTLED';

  if (shutdownTimeoutHandle !== null) {
    clearTimeout(shutdownTimeoutHandle);
    shutdownTimeoutHandle = null;
  }

  // Cleanup 1 — Temporal client.
  try {
    await closeTemporalClient();
  } catch (err) {
    logger.error('temporal client close failed', {
      error_class: err instanceof Error ? err.name : 'Unknown',
    });
  }

  // Cleanup 2 — pools. dispatcherPool first, then the app pool. Each
  // independently attempted so one failure does not skip the other.
  try {
    await dispatcherPool.end();
    logger.info('dispatcher pool closed');
  } catch (err) {
    logger.error('dispatcher pool close failed', {
      error_class: err instanceof Error ? err.name : 'Unknown',
    });
  }

  try {
    await appPool.end();
    logger.info('app pool closed');
  } catch (err) {
    logger.error('app pool close failed', {
      error_class: err instanceof Error ? err.name : 'Unknown',
    });
  }

  if (fatalRecorded) {
    logger.error('worker terminated with fatal error', {
      component: fatalComponent,
      error_class: fatalErrorClass,
    });
    process.exit(1);
  }

  logger.info('worker shutdown complete');
  // Natural exit: main resolves, event loop empties, process ends.
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Worker failed to start:', err);
    process.exit(1);
  });
}
