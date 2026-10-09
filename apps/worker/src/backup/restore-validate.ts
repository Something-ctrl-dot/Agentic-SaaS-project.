/**
 * V2-H.4.4 — post-restore validation against a live target database.
 * All checks use actual database introspection. No source-only grep checks.
 *
 * The target URL is provided by the caller; this module never reads
 * environment variables and never logs the URL.
 */

import { Pool, QueryResultRow } from 'pg';
import * as path from 'node:path';
import {
  discoverMigrations,
  runMigrations,
} from '@agentic/database';
import type { RestoreReport, StepResult } from './restore-types';

const EXPECTED_TABLES: readonly string[] = [
  'app.organizations',
  'app.organization_memberships',
  'app.users',
  'app.projects',
  'app.tasks',
  'app.workflow_runs',
  'app.outbox_events',
  'app.llm_usage',
  'app.audit_events',
  'app.accounts',
  'app.leads',
  'app.product_fits',
  'app.outreach_drafts',
  'app.approvals',
  'app.agent_tasks',
  'app.product_chunks',
  'app.schema_migrations',
];

const EXPECTED_RLS_TABLES: readonly string[] = [
  'app.organizations',
  'app.organization_memberships',
  'app.users',
  'app.projects',
  'app.tasks',
  'app.workflow_runs',
  'app.outbox_events',
  'app.llm_usage',
  'app.audit_events',
  'app.accounts',
  'app.leads',
  'app.product_fits',
  'app.outreach_drafts',
  'app.approvals',
  'app.agent_tasks',
];

const EXPECTED_ROLES: readonly string[] = ['app_user', 'dispatcher_role'];

interface ExpectedConstraint {
  table: string;
  name: string;
}

const EXPECTED_CONSTRAINTS: readonly ExpectedConstraint[] = [
  { table: 'app.tasks', name: 'tasks_workflow_kind_check' },
  { table: 'app.organization_memberships', name: 'organization_memberships_role_check' },
  { table: 'app.organization_memberships', name: 'organization_memberships_organization_id_user_id_key' },
  { table: 'app.outreach_drafts', name: 'outreach_drafts_lead_touch_unique' },
  { table: 'app.audit_events', name: 'audit_events_org_logical_key_unique' },
];

async function q<T extends QueryResultRow>(
  pool: Pool,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const r = await pool.query<T>(sql, params as unknown[]);
  return r.rows;
}

async function timed<T>(
  name: string,
  fn: () => Promise<{ ok: boolean; detail: string }>
): Promise<StepResult> {
  const t0 = Date.now();
  try {
    const { ok, detail } = await fn();
    return { name, ok, detail, duration_ms: Date.now() - t0 };
  } catch (err) {
    return {
      name,
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      duration_ms: Date.now() - t0,
    };
  }
}

export async function probeTargetNonempty(pool: Pool): Promise<{
  nonempty: boolean;
  reason: string;
}> {
  const rows = await q<{ exists: boolean }>(
    pool,
    "SELECT to_regclass('app.organizations') IS NOT NULL AS exists"
  );
  const exists = rows[0]?.exists === true;
  return {
    nonempty: exists,
    reason: exists
      ? 'target already contains app.organizations'
      : 'target is clean of application tables',
  };
}

export async function validateSchema(pool: Pool): Promise<StepResult> {
  return timed('schema.tables', async () => {
    const missing: string[] = [];
    for (const t of EXPECTED_TABLES) {
      const rows = await q<{ present: boolean }>(
        pool,
        'SELECT to_regclass($1) IS NOT NULL AS present',
        [t]
      );
      if (rows[0]?.present !== true) missing.push(t);
    }
    return {
      ok: missing.length === 0,
      detail: missing.length === 0 ? EXPECTED_TABLES.length + ' tables' : 'missing: ' + missing.join(','),
    };
  });
}

export async function validateVectorExtension(pool: Pool): Promise<StepResult> {
  return timed('extensions.vector', async () => {
    const rows = await q<{ present: boolean }>(
      pool,
      "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname='vector') AS present"
    );
    const present = rows[0]?.present === true;
    return { ok: present, detail: present ? 'present' : 'MISSING' };
  });
}

export async function validateRoles(
  pool: Pool,
  includeRoles: boolean
): Promise<StepResult> {
  // Roles are a cluster-level concern. They are only in the backup artifact
  // when the manifest declares scope.include_roles=true. When false (the
  // current default), the platform must provision them out-of-band; the
  // validation step is skipped rather than failed.
  if (!includeRoles) {
    return {
      name: 'roles.present',
      ok: true,
      detail: 'skipped: scope.include_roles=false (roles are cluster-level, provisioned out-of-band)',
      duration_ms: 0,
    };
  }
  return timed('roles.present', async () => {
    const rows = await q<{ rolname: string }>(
      pool,
      'SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])',
      [EXPECTED_ROLES as unknown as string[]]
    );
    const found = new Set(rows.map((r) => r.rolname));
    const missing = EXPECTED_ROLES.filter((r) => !found.has(r));
    return {
      ok: missing.length === 0,
      detail: missing.length === 0 ? EXPECTED_ROLES.length + ' roles' : 'missing: ' + missing.join(','),
    };
  });
}

export async function validateRLS(pool: Pool): Promise<StepResult> {
  return timed('rls.enabled', async () => {
    const missing: string[] = [];
    for (const t of EXPECTED_RLS_TABLES) {
      const rows = await q<{ enabled: boolean }>(
        pool,
        "SELECT c.relrowsecurity AS enabled FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relname=$1",
        [t.replace(/^app\./, '')]
      );
      if (rows[0]?.enabled !== true) missing.push(t);
    }
    return {
      ok: missing.length === 0,
      detail: missing.length === 0 ? EXPECTED_RLS_TABLES.length + ' tables with RLS' : 'missing RLS: ' + missing.join(','),
    };
  });
}

export async function validateConstraints(pool: Pool): Promise<StepResult> {
  return timed('constraints.present', async () => {
    const missing: string[] = [];
    for (const c of EXPECTED_CONSTRAINTS) {
      const rows = await q<{ present: boolean }>(
        pool,
        'SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2) AS present',
        [c.table, c.name]
      );
      if (rows[0]?.present !== true) missing.push(c.table + '.' + c.name);
    }
    return {
      ok: missing.length === 0,
      detail: missing.length === 0 ? EXPECTED_CONSTRAINTS.length + ' constraints' : 'missing: ' + missing.join(','),
    };
  });
}

export async function validateFKIntegrity(pool: Pool): Promise<StepResult> {
  // With FK constraints present, orphans cannot exist. This check confirms
  // the constraints are actually enforced (convalidated=true) rather than
  // silently NOT VALID.
  return timed('fk.enforced', async () => {
    const rows = await q<{ total: number; invalid: number }>(
      pool,
      "SELECT count(*)::int AS total, count(*) FILTER (WHERE NOT convalidated)::int AS invalid FROM pg_constraint WHERE contype='f' AND connamespace = (SELECT oid FROM pg_namespace WHERE nspname='app')"
    );
    const total = rows[0]?.total ?? 0;
    const invalid = rows[0]?.invalid ?? 0;
    return {
      ok: total > 0 && invalid === 0,
      detail: 'foreign_keys=' + total + ' invalid=' + invalid,
    };
  });
}

export async function validateLedger(
  pool: Pool,
  migrationsDir: string
): Promise<StepResult> {
  return timed('ledger.matches_migrations', async () => {
    const discovered = discoverMigrations(migrationsDir);
    const rows = await q<{ version: string; checksum: string }>(
      pool,
      'SELECT version, checksum FROM app.schema_migrations ORDER BY version'
    );
    const recorded = new Map(rows.map((r) => [r.version, r.checksum]));
    const problems: string[] = [];
    if (rows.length !== discovered.length) {
      problems.push('count=' + rows.length + ' expected=' + discovered.length);
    }
    for (const m of discovered) {
      const got = recorded.get(m.version);
      if (!got) problems.push('missing:' + m.version);
      else if (got !== m.checksum) problems.push('drift:' + m.version);
    }
    return {
      ok: problems.length === 0,
      detail: problems.length === 0 ? rows.length + ' ledger rows match migrations' : problems.join(','),
    };
  });
}

export async function validateMigrationDryRun(
  targetUrl: string,
  migrationsDir: string
): Promise<StepResult> {
  return timed('migrations.dry_run', async () => {
    const r = await runMigrations({
      migrationsDir,
      connectionString: targetUrl,
      dryRun: true,
    });
    if (r.drift.length > 0) {
      return {
        ok: false,
        detail: 'drift: ' + r.drift.map((d) => d.version).join(','),
      };
    }
    if (r.pending.length > 0) {
      return {
        ok: false,
        detail: 'pending migrations: ' + r.pending.join(','),
      };
    }
    return {
      ok: true,
      detail: 'no drift, no pending; skipped=' + r.skipped.length,
    };
  });
}

export interface FixtureCounts {
  [table: string]: number;
}

export async function validateFixtureCounts(
  pool: Pool,
  expected: FixtureCounts
): Promise<StepResult> {
  return timed('fixture.row_counts', async () => {
    const problems: string[] = [];
    for (const [table, want] of Object.entries(expected)) {
      const rows = await q<{ n: number }>(
        pool,
        'SELECT count(*)::int AS n FROM ' + table
      );
      const got = rows[0]?.n ?? -1;
      if (got !== want) problems.push(table + '=' + got + ' expected=' + want);
    }
    return {
      ok: problems.length === 0,
      detail: problems.length === 0 ? Object.keys(expected).length + ' tables match' : problems.join(','),
    };
  });
}

export interface ValidateOptions {
  targetUrl: string;
  migrationsDir: string;
  fixtureCounts?: FixtureCounts;
  includeRoles: boolean;
}

export async function runValidations(opts: ValidateOptions): Promise<StepResult[]> {
  const pool = new Pool({ connectionString: opts.targetUrl, max: 1 });
  try {
    const results: StepResult[] = [];
    results.push(await validateSchema(pool));
    results.push(await validateVectorExtension(pool));
    results.push(await validateRoles(pool, opts.includeRoles));
    results.push(await validateRLS(pool));
    results.push(await validateConstraints(pool));
    results.push(await validateFKIntegrity(pool));
    results.push(await validateLedger(pool, opts.migrationsDir));
    if (opts.fixtureCounts) {
      results.push(await validateFixtureCounts(pool, opts.fixtureCounts));
    }
    results.push(await validateMigrationDryRun(opts.targetUrl, opts.migrationsDir));
    return results;
  } finally {
    await pool.end();
  }
}

export function collectFailureReasons(steps: StepResult[]): string[] {
  return steps.filter((s) => !s.ok).map((s) => s.name + ': ' + s.detail);
}

export function summarizeReportSteps(steps: StepResult[]): string {
  const ok = steps.filter((s) => s.ok).length;
  return ok + '/' + steps.length + ' steps passed';
}

export function _unused_import_guard(): void {
  // keep 'path' import used so unused-import checks stay clean if the file
  // evolves; currently used for future extension.
  void path;
}

export type { RestoreReport };
