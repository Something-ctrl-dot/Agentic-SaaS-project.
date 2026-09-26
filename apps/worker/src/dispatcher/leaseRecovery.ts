import { setTimeout as delay } from 'timers/promises';
import { createLogger } from '@agentic/observability';
import { reclaimExpiredLeases } from '@agentic/database';

const LEASE_RECOVERY_INTERVAL_MS = 5000;

const logger = createLogger({ service: 'worker', component: 'leaseRecovery' });

function log(level: 'info' | 'error', msg: string, meta: Record<string, unknown> = {}): void {
  logger[level](msg, meta);
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // aborted
  }
}

export async function runLeaseRecovery(signal: AbortSignal): Promise<void> {
  log('info', 'lease recovery starting');
  while (!signal.aborted) {
    try {
      const reclaimed = await reclaimExpiredLeases();
      if (reclaimed.length > 0) {
        log('info', 'reclaimed expired leases', {
          count: reclaimed.length,
          eventIds: reclaimed.map((e) => e.id),
        });
      }
    } catch (err) {
      log('error', 'lease recovery error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await abortableSleep(LEASE_RECOVERY_INTERVAL_MS, signal);
  }
  log('info', 'lease recovery stopped');
}
