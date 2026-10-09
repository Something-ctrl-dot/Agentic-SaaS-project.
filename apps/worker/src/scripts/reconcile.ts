/**
 * V2-H.4.6 — read-only Temporal/outbox reconciliation CLI.
 *
 * Usage (from apps/worker):
 *   npx ts-node src/scripts/reconcile.ts          # JSON report to stdout
 *
 * Always writes a JSON ReconciliationReport to stdout (machine-readable
 * preferred, matching the backup-health CLI convention).
 *
 * Exit codes:
 *   0  all_consistent = true
 *   1  not all_consistent (review required / conflict / temporal unreachable)
 *   2  fatal error (config missing, DB unreachable)
 *
 * Guarantees:
 *   - ZERO writes. No INSERT/UPDATE/DELETE/DDL.
 *   - No Temporal cancellation. No workflow start.
 *   - The only Temporal call is `getHandle(id).describe()` per workflow_run.
 *   - Never prints DATABASE_URL / TEMPORAL_ADDRESS / any secret.
 */

import { Pool } from 'pg';
import { reconcile } from '../recovery/inspect';
import { getTemporalClient, closeTemporalClient } from '../temporalClient';
import { log } from '../backup/log';

async function main(): Promise<void> {
  const conn = process.env.DATABASE_URL_DISPATCHER;
  if (!conn) {
    console.error('[reconcile] FATAL: DATABASE_URL_DISPATCHER is required');
    process.exit(2);
  }

  const pool = new Pool({ connectionString: conn, max: 1 });
  try {
    const temporal = getTemporalClient();
    const report = await reconcile({ pool, temporal });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');

    // Log a compact summary to stderr so it can be seen alongside the JSON.
    log(report.all_consistent ? 'info' : 'warn', 'reconcile.result', {
      total: report.totals.total,
      consistent: report.totals.CONSISTENT,
      review_required: report.totals.REVIEW_REQUIRED,
      conflict: report.totals.CONFLICT,
      temporal_unavailable: report.totals.TEMPORAL_UNAVAILABLE,
      insufficient_evidence: report.totals.INSUFFICIENT_EVIDENCE,
      temporal_reachable: report.temporal_reachable,
      all_consistent: report.all_consistent,
    });

    process.exit(report.all_consistent ? 0 : 1);
  } catch (err) {
    log('error', 'reconcile.fatal', {
      reason: err instanceof Error ? err.message : String(err),
    });
    process.exit(2);
  } finally {
    await pool.end().catch(() => undefined);
    await closeTemporalClient().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(
    '[reconcile] FATAL',
    err instanceof Error ? err.message : String(err)
  );
  process.exit(2);
});
