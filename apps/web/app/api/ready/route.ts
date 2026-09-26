/**
 * Phase 3.19: readiness endpoint.
 *
 * Checks PostgreSQL reachability only. Uses the shared @agentic/database
 * pool with a 2-second bounded probe (Promise.race). Does not modify the
 * global pool configuration.
 *
 * Success: 200 {status:'ready', service:'web', ts}
 * Failure: 503 {status:'not_ready', service:'web', ts}
 *
 * Never includes raw errors, stack traces, or connection info.
 * Logs warn on failure only.
 */

import { pool } from '@agentic/database';
import { createLogger } from '@agentic/observability';

const logger = createLogger({ service: 'web', component: 'health' });
const PROBE_TIMEOUT_MS = 2000;

async function probeDb(): Promise<void> {
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('readiness_timeout')),
          PROBE_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  try {
    await probeDb();
    return Response.json({
      status: 'ready',
      service: 'web',
      ts: new Date().toISOString(),
    });
  } catch {
    logger.warn('readiness check failed', { status: 'not_ready' });
    return Response.json(
      {
        status: 'not_ready',
        service: 'web',
        ts: new Date().toISOString(),
      },
      { status: 503 }
    );
  }
}
