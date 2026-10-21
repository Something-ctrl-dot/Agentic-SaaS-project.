/**
 * V2-H.4.4.1 — restore CLI runner, extracted for exit-code testability.
 *
 * Production entrypoint (src/scripts/restore.ts) calls runRestoreCli with
 * restoreFn: runRestore. Tests call it with a stub restoreFn to verify the
 * exit-code contract without a live database.
 *
 * runRestoreCli does NOT call process.exit. It returns the exit code; the
 * caller is responsible for process.exit. Exceptions thrown by restoreFn
 * (or by config load, arg parsing, or report output) propagate to the
 * caller. The production caller's `.catch` handler exits 1 for any
 * uncaught exception, preserving the existing error contract.
 *
 * No environment variable, CLI argument, or configuration reaches
 * `restoreFn` — it is a pure function parameter, so the seam cannot be
 * enabled accidentally in production.
 */

import * as path from 'node:path';
import { loadRestoreConfig } from './restore-config';
import { repoRoot } from './config';
import { log } from './log';
import type { RunRestoreOptions } from './restore-engine';
import type { RestoreConfig, RestoreReport } from './restore-types';

export interface RunRestoreCliOptions {
  /** The restore function to invoke. Production passes `runRestore`. */
  restoreFn: (
    cfg: RestoreConfig,
    opts: RunRestoreOptions
  ) => Promise<RestoreReport>;
  /** argv, including node/script prefix. Production passes `process.argv`. */
  argv: readonly string[];
}

export async function runRestoreCli(
  opts: RunRestoreCliOptions
): Promise<number> {
  const jsonMode = opts.argv.includes('--json');
  const idIndex = opts.argv.indexOf('--id');
  const idOverride =
    idIndex >= 0 && idIndex + 1 < opts.argv.length
      ? opts.argv[idIndex + 1]
      : null;

  const cfg = loadRestoreConfig();
  if (idOverride) {
    cfg.artifactId = idOverride;
  }

  const migrationsDir = path.join(
    repoRoot(),
    'packages',
    'database',
    'migrations'
  );

  const report = await opts.restoreFn(cfg, { migrationsDir });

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

  return report.restore_status === 'ok' ? 0 : 1;
}
