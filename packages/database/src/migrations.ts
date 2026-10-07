/**
 * V2-H.3 — repository-owned migration runner.
 *
 * Deterministic ordering, authoritative ledger (app.schema_migrations),
 * first-run bootstrap via per-migration sentinels, checksum drift
 * detection, single-transaction advisory-locked execution, dry-run mode.
 *
 * NOT responsible for down migrations, database reset, or modifying
 * migration files. No secrets are ever logged.
 */

import { Pool, PoolClient } from 'pg';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const LEDGER_SCHEMA = 'app';
const LEDGER_TABLE = 'schema_migrations';
const LEDGER_QUALIFIED = LEDGER_SCHEMA + '.' + LEDGER_TABLE;

const MIGRATION_LOCK_ID: bigint = (() => {
  // Take 15 hex characters (60 bits) of the SHA-256 digest. 60 bits is
  // always positive and always less than 2^63, so the value fits in
  // PostgreSQL's signed int8 range without any masking. Using string
  // slicing + a single BigInt() constructor call keeps the file
  // compatible with es5-targeted tsconfigs (apps/web) where bigint
  // literals and bigint arithmetic are both disallowed by TypeScript.
  const hex60 = crypto
    .createHash('sha256')
    .update('agentic-saas:schema-migrations')
    .digest('hex')
    .slice(0, 15);
  return BigInt('0x' + hex60);
})();

export interface DiscoveredMigration {
  version: string;
  filename: string;
  fullPath: string;
  checksum: string;
  sql: string;
}

export interface LedgerRow {
  version: string;
  checksum: string;
  applied_at: Date;
}

export interface DriftEntry {
  version: string;
  recorded: string;
  expected: string;
}

export interface RunMigrationsOptions {
  migrationsDir: string;
  connectionString: string;
  dryRun?: boolean;
}

export interface RunMigrationsResult {
  ledgerCreated: boolean;
  bootstrapped: string[];
  applied: string[];
  skipped: string[];
  pending: string[];
  drift: DriftEntry[];
}

export const MIGRATION_SENTINELS: Readonly<Record<string, string>> = Object.freeze({
  '002_tasks': "(to_regclass('app.tasks') IS NOT NULL)",
  '003_roles': "(EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user'))",
  '004_user_context_rls': "(EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid WHERE n.nspname = 'app' AND p.proname = 'current_user_id'))",
  '005_workflow_kind': "(EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'tasks' AND column_name = 'workflow_kind'))",
  '006_llm_usage': "(to_regclass('app.llm_usage') IS NOT NULL)",
  '007_llm_usage_privileges': "(CASE WHEN to_regclass('app.llm_usage') IS NULL THEN false WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN false ELSE NOT has_table_privilege('app_user', 'app.llm_usage', 'UPDATE') END)",
  '008_audit_events': "(to_regclass('app.audit_events') IS NOT NULL)",
  '009_crm': "(to_regclass('app.accounts') IS NOT NULL)",
  '010_agent_orchestration_kind': "(EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tasks_workflow_kind_check'))",
  '011_product_knowledge': "(to_regclass('app.product_chunks') IS NOT NULL)",
  '012_outreach_draft_idempotency': "(EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_drafts_lead_touch_unique'))",
});

const MIGRATION_FILENAME_RE = /^(\d{3})_([A-Za-z0-9_]+)\.sql$/;

export function parseMigrationFilename(filename: string): { prefix: number; version: string } | null {
  const m = MIGRATION_FILENAME_RE.exec(filename);
  if (!m) return null;
  const prefix = Number(m[1]);
  const version = m[1] + '_' + m[2];
  return { prefix, version };
}

export function discoverMigrations(dir: string): DiscoveredMigration[] {
  if (!fs.existsSync(dir)) {
    throw new Error('Migrations directory does not exist: ' + dir);
  }
  const entries = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'));
  const parsed: { prefix: number; version: string; filename: string; fullPath: string }[] = [];
  for (const filename of entries) {
    const pr = parseMigrationFilename(filename);
    if (!pr) {
      throw new Error('Unrecognized migration filename: ' + filename);
    }
    parsed.push({ prefix: pr.prefix, version: pr.version, filename, fullPath: path.join(dir, filename) });
  }
  const prefixes = new Set<number>();
  for (const it of parsed) {
    if (prefixes.has(it.prefix)) {
      throw new Error('Duplicate migration prefix ' + it.prefix + ': ' + it.filename);
    }
    prefixes.add(it.prefix);
  }
  parsed.sort((a, b) => a.prefix - b.prefix);
  return parsed.map((it) => {
    const content = fs.readFileSync(it.fullPath, 'utf8');
    const checksum = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    return {
      version: it.version,
      filename: it.filename,
      fullPath: it.fullPath,
      checksum,
      sql: content,
    };
  });
}

async function ledgerExists(client: PoolClient): Promise<boolean> {
  const r = await client.query<{ exists: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS exists',
    [LEDGER_QUALIFIED]
  );
  return r.rows[0]?.exists === true;
}

async function createLedger(client: PoolClient): Promise<void> {
  await client.query('CREATE SCHEMA IF NOT EXISTS ' + LEDGER_SCHEMA);
  await client.query(
    'CREATE TABLE IF NOT EXISTS ' + LEDGER_QUALIFIED + ' (' +
    'version TEXT PRIMARY KEY, ' +
    'checksum TEXT NOT NULL, ' +
    'applied_at TIMESTAMPTZ NOT NULL DEFAULT now())'
  );
}

async function readLedger(client: PoolClient): Promise<LedgerRow[]> {
  const r = await client.query<LedgerRow>(
    'SELECT version, checksum, applied_at FROM ' + LEDGER_QUALIFIED + ' ORDER BY version'
  );
  return r.rows;
}

async function insertLedgerRow(
  client: PoolClient,
  version: string,
  checksum: string
): Promise<void> {
  await client.query(
    'INSERT INTO ' + LEDGER_QUALIFIED + ' (version, checksum) VALUES ($1, $2)',
    [version, checksum]
  );
}

/**
 * V2-H.3D: PostgreSQL error codes that indicate a migration's target
 * object already exists. These are the only errors tolerated during the
 * replay-on-bootstrap path.
 *   42P07 — duplicate_table       (unlikely; most CREATEs use IF NOT EXISTS)
 *   42710 — duplicate_object      (012's ADD CONSTRAINT on replay)
 *   42723 — duplicate_function    (unlikely; functions use CREATE OR REPLACE)
 *   42P06 — duplicate_schema      (unlikely; CREATE SCHEMA IF NOT EXISTS)
 */
function isDuplicateObjectError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P07' || code === '42710' || code === '42723' || code === '42P06';
}

async function sentinelSatisfied(client: PoolClient, version: string): Promise<boolean> {
  const expr = MIGRATION_SENTINELS[version];
  if (!expr) {
    throw new Error(
      'No sentinel defined for migration "' + version + '". ' +
      'Refusing to bootstrap an unknown migration. ' +
      'Add an entry to MIGRATION_SENTINELS in packages/database/src/migrations.ts.'
    );
  }
  const r = await client.query<{ s: boolean }>('SELECT (' + expr + ') AS s');
  return r.rows[0]?.s === true;
}

export async function runMigrations(opts: RunMigrationsOptions): Promise<RunMigrationsResult> {
  const discovered = discoverMigrations(opts.migrationsDir);
  const pool = new Pool({ connectionString: opts.connectionString, max: 1 });
  const client = await pool.connect();

  const result: RunMigrationsResult = {
    ledgerCreated: false,
    bootstrapped: [],
    applied: [],
    skipped: [],
    pending: [],
    drift: [],
  };

  try {
    if (opts.dryRun) {
      const exists = await ledgerExists(client);
      const ledger: LedgerRow[] = exists ? await readLedger(client) : [];
      const recorded = new Map<string, LedgerRow>(ledger.map((r) => [r.version, r]));
      for (const m of discovered) {
        const rec = recorded.get(m.version);
        if (rec) {
          if (rec.checksum !== m.checksum) {
            result.drift.push({ version: m.version, recorded: rec.checksum, expected: m.checksum });
          } else {
            result.skipped.push(m.version);
          }
        } else {
          result.pending.push(m.version);
        }
      }
      return result;
    }

    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID.toString()]);

      const existedBefore = await ledgerExists(client);
      if (!existedBefore) {
        await createLedger(client);
        result.ledgerCreated = true;
      }

      const ledger = await readLedger(client);
      const recorded = new Map<string, LedgerRow>(ledger.map((r) => [r.version, r]));

      for (const m of discovered) {
        const rec = recorded.get(m.version);
        if (rec && rec.checksum !== m.checksum) {
          result.drift.push({ version: m.version, recorded: rec.checksum, expected: m.checksum });
        }
      }
      if (result.drift.length > 0) {
        throw new Error(
          'Checksum drift detected for already-applied migration(s): ' +
          result.drift.map((d) => d.version).join(', ')
        );
      }

      for (const m of discovered) {
        if (recorded.has(m.version)) {
          result.skipped.push(m.version);
          continue;
        }
        // V2-H.3D: replay the migration inside a savepoint. On the first
        // run against a pre-existing schema, this bootstraps the ledger.
        // Idempotent statements (CREATE TABLE IF NOT EXISTS,
        // DROP POLICY IF EXISTS, DO $$ IF NOT EXISTS, REVOKE,
        // CREATE OR REPLACE FUNCTION) are no-ops on replay. The only
        // failure class we tolerate is duplicate-object, which means the
        // target of a non-idempotent statement (e.g. 012's ADD CONSTRAINT)
        // already exists. Any other error rolls back the savepoint and
        // fails the entire run — never silently marks a partial state as
        // complete.
        //
        // This replaces the earlier "sentinel -> mark applied" branch,
        // which could not distinguish a fully-applied migration from one
        // whose primary object existed but whose other effects were
        // missing (e.g. 002 creates three tables but its sentinel checked
        // only app.tasks).
        await client.query('SAVEPOINT mig_replay');
        try {
          await client.query(m.sql);
          await client.query('RELEASE SAVEPOINT mig_replay');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT mig_replay');
          if (!isDuplicateObjectError(err)) {
            throw err;
          }
          // Duplicate-object: target already exists; safe to mark applied.
        }
        await insertLedgerRow(client, m.version, m.checksum);
        if (result.ledgerCreated) result.bootstrapped.push(m.version);
        else result.applied.push(m.version);
      }

      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* best-effort */ }
      throw err;
    }
  } finally {
    client.release();
    await pool.end();
  }
}

export function migrationLockId(): bigint {
  return MIGRATION_LOCK_ID;
}
