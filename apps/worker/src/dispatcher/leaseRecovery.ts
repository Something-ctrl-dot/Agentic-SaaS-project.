import { setTimeout as delay } from 'timers/promises';
import { reclaimExpiredLeases } from '@agentic/database';

const LEASE_RECOVERY_INTERVAL_MS = 5000;

function log(level: 'info' | 'error', msg: string, meta: Record<string, unknown> = {}): void {
  const entry = { ts: new Date().toISOString(), level, msg, component: 'leaseRecovery', ...meta };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else console.log(line);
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
