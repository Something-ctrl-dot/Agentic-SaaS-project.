/**
 * V2-H.4.3 — retention CLI.
 *
 * Usage (from apps/worker):
 *   npx ts-node src/scripts/backup-retention.ts [--dry-run|--apply] [--json]
 *
 * Default is --dry-run. --apply performs deletion.
 *
 * In dry-run mode the JSON output uses "would_delete" (not "deleted") so
 * that "nothing was actually removed" is unambiguous.
 */

import { loadBackupConfig } from '../backup/config';
import { computeRetentionPlan, applyRetention, RETENTION_POLICY } from '../backup/retention';
import { log } from '../backup/log';

async function main(): Promise<void> {
  const jsonMode = process.argv.includes('--json');
  const apply = process.argv.includes('--apply');
  const dryRun = !apply;

  const cfg = loadBackupConfig();
  const plan = await computeRetentionPlan(cfg.primaryDir);
  const result = await applyRetention(
    cfg.primaryDir,
    cfg.secondaryDir,
    plan,
    dryRun
  );

  if (jsonMode) {
    const base = {
      dry_run: dryRun,
      policy: RETENTION_POLICY,
      keep: plan.keep,
      delete: plan.delete,
      skipped_malformed: plan.skipped_malformed,
      missing: result.missing,
    };
    const out = dryRun
      ? { ...base, would_delete: plan.delete }
      : { ...base, deleted: result.deleted };
    process.stdout.write(JSON.stringify(out) + '\n');
  } else {
    log('info', 'retention.plan', {
      dry_run: dryRun,
      keep: plan.keep.length,
      delete: plan.delete.length,
      skipped_malformed: plan.skipped_malformed.length,
      policy: RETENTION_POLICY,
    });
    for (const id of plan.delete) {
      log('info', dryRun ? 'retention.would_delete' : 'retention.deleted', {
        backup_id: id,
      });
    }
  }
  process.exit(0);
}

main().catch((err) => {
  log('error', 'retention.fatal', {
    reason: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
