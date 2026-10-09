/**
 * V2-H.4.4 — restore CLI.
 *
 * Usage (from apps/worker):
 *   npx ts-node src/scripts/restore.ts             # restore newest valid artifact
 *   npx ts-node src/scripts/restore.ts --json      # machine-readable report
 *   npx ts-node src/scripts/restore.ts --id <id>   # specific backup id
 *
 * Required env (all fail-closed):
 *   RESTORE_TARGET_ENV          must be "disposable"
 *   RESTORE_TARGET_URL          postgres:// URL of a disposable DB
 *   RESTORE_ARTIFACT_DIR        absolute path to the backup dir
 *   BACKUP_ENCRYPTION_KEY       same key used by the backup command
 *
 * Optional env:
 *   RESTORE_ARTIFACT_ID                  select specific backup id
 *   RESTORE_ALLOW_NONEMPTY=1             allow restore into a non-empty target
 *   RESTORE_PROTECTED_HOSTS              extra comma-separated protected substrings
 *   RESTORE_PG_RESTORE_PATH              default "pg_restore"
 *   RESTORE_PG_RESTORE_CONTAINER         run pg_restore via docker exec
 *   RESTORE_PG_RESTORE_CONTAINER_CONN    container-reachable --dbname value
 *
 * Exit codes: 0 ok, 1 any failure.
 *
 * The CLI NEVER logs the target URL, the DB password, or the encryption key.
 */

import * as path from 'node:path';
import { loadRestoreConfig } from '../backup/restore-config';
import { runRestore } from '../backup/restore-engine';
import { repoRoot } from '../backup/config';
import { log } from '../backup/log';

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function main(): Promise<void> {
  const jsonMode = process.argv.includes('--json');

  const cfg = loadRestoreConfig();
  if (argValue('--id')) {
    cfg.artifactId = argValue('--id');
  }

  const migrationsDir = path.join(
    repoRoot(),
    'packages',
    'database',
    'migrations'
  );

  const report = await runRestore(cfg, { migrationsDir });

  if (jsonMode) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    log(report.restore_status === 'ok' ? 'info' : 'error', 'restore.result', {
      status: report.restore_status,
      backup_id: report.backup_id,
      target_host: report.target_host,
      target_db: report.target_db,
      steps_ok: report.steps.filter((s) => s.ok).length,
      steps_total: report.steps.length,
      reason: report.reason,
    });
  }
  process.exit(report.restore_status === 'ok' ? 0 : 1);
}

main().catch((err) => {
  log('error', 'restore.fatal', {
    reason: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
