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
 *   RESTORE_PG_RESTORE_TIMEOUT_MS        default 30 minutes
 *
 * Exit codes: 0 ok, 1 any failure.
 *
 * The CLI NEVER logs the target URL, the DB password, or the encryption key.
 *
 * Since V2-H.4.4.1, the CLI runner is extracted to ../backup/restore-cli.ts
 * so its exit-code contract can be unit-tested with an injected restoreFn.
 * Production execution always passes the real `runRestore`.
 */

import { runRestore } from '../backup/restore-engine';
import { runRestoreCli } from '../backup/restore-cli';
import { log } from '../backup/log';

async function main(): Promise<void> {
  const code = await runRestoreCli({
    restoreFn: runRestore,
    argv: process.argv,
  });
  process.exit(code);
}

main().catch((err) => {
  log('error', 'restore.fatal', {
    reason: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
