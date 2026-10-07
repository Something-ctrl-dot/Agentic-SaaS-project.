/**
 * V2-H.3 — CLI wrapper for the repository-owned migration runner.
 *
 * Usage (from apps/worker):
 *   npx ts-node src/scripts/migrate.ts             # apply pending migrations
 *   npx ts-node src/scripts/migrate.ts --dry-run   # inspect only, no mutation
 *
 * Requires DATABASE_URL_SUPERUSER (the migration role is the schema owner).
 * Never logs secrets; never resets the database; never runs down migrations.
 */

import * as path from 'node:path';
import { runMigrations } from '@agentic/database';

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', '..', '..', 'packages', 'database', 'migrations');

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');

  const conn = process.env.DATABASE_URL_SUPERUSER;
  if (!conn) {
    console.error('[migrate] FATAL: DATABASE_URL_SUPERUSER is required');
    process.exit(2);
  }

  console.log('[migrate] dir   = ' + MIGRATIONS_DIR);
  console.log('[migrate] mode  = ' + (dryRun ? 'DRY-RUN' : 'APPLY'));

  try {
    const result = await runMigrations({
      migrationsDir: MIGRATIONS_DIR,
      connectionString: conn,
      dryRun,
    });

    if (dryRun) {
      console.log('[migrate] ledger created this run: ' + result.ledgerCreated);
      console.log('[migrate] applied  : ' + JSON.stringify(result.skipped));
      console.log('[migrate] pending  : ' + JSON.stringify(result.pending));
      console.log('[migrate] drift    : ' + JSON.stringify(result.drift));
      console.log('[migrate] dry-run complete; no database mutation performed');
      process.exit(result.drift.length > 0 ? 1 : 0);
    }

    console.log('[migrate] ledger created this run: ' + result.ledgerCreated);
    console.log('[migrate] bootstrapped: ' + JSON.stringify(result.bootstrapped));
    console.log('[migrate] applied     : ' + JSON.stringify(result.applied));
    console.log('[migrate] skipped     : ' + JSON.stringify(result.skipped));
    console.log('[migrate] complete');
    process.exit(0);
  } catch (err) {
    console.error('[migrate] FATAL: ' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[migrate] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
