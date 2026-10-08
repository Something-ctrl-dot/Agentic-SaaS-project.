/**
 * V2-H.4.3 — health CLI.
 *
 * Usage (from apps/worker):
 *   npx ts-node src/scripts/backup-health.ts [--json]
 *
 * Always writes a JSON HealthReport to stdout (machine-readable preferred).
 * Exit codes: 0 healthy | 2 degraded | 3 unhealthy | 4 no-backups.
 */

import { loadBackupConfig } from '../backup/config';
import { computeHealth, parseMaxAgeSeconds } from '../backup/health';
import { log } from '../backup/log';

async function main(): Promise<void> {
  const cfg = loadBackupConfig();
  const maxAgeSeconds = parseMaxAgeSeconds(
    process.env.BACKUP_HEALTH_MAX_AGE_SECONDS
  );

  const report = await computeHealth({
    primaryDir: cfg.primaryDir,
    secondaryDir: cfg.secondaryDir,
    maxAgeSeconds,
  });

  process.stdout.write(JSON.stringify(report, null, 2) + '\n');

  if (report.status !== 'healthy') {
    log('warn', 'health.not_healthy', {
      status: report.status,
      issues: report.issues,
    });
  }

  const code =
    report.status === 'healthy'
      ? 0
      : report.status === 'degraded'
      ? 2
      : report.status === 'unhealthy'
      ? 3
      : 4;
  process.exit(code);
}

main().catch((err) => {
  log('error', 'health.fatal', {
    reason: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
