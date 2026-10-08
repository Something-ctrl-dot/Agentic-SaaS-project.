/**
 * V2-H.3 — repository-owned migration runner.
 * V2-H.3F — safe ledgerless bootstrap via state classification.
 *
 * Deterministic ordering. Authoritative ledger (app.schema_migrations).
 * For migrations absent from the ledger, a per-migration classifier
 * classifies the current DB state as exactly one of:
 *
 *   NOT_APPLIED       — none of the migration's postconditions are present
 *   FULLY_APPLIED     — every postcondition is present and correct
 *   PARTIAL_OR_DRIFTED — some but not all postconditions are present
 *
 * Behavior:
 *   NOT_APPLIED       → execute the migration SQL, then insert ledger row
 *   FULLY_APPLIED     → insert ledger row WITHOUT executing SQL
 *   PARTIAL_OR_DRIFTED → fail closed: do not execute, do not record
 *
 * The runner no longer swallows duplicate-object errors during bootstrap.
 * The FULLY_APPLIED classifier — not error swallowing — is what protects
 * against re-running an already-applied migration.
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
  // 15 hex chars (60 bits) of the SHA-256 digest. Positive, less than
  // 2^63, fits PostgreSQL's signed int8. Uses string slicing + one
  // BigInt() constructor call to stay es5-tsconfig compatible.
  const hex60 = crypto
    .createHash('sha256')
    .update('agentic-saas:schema-migrations')
    .digest('hex')
    .slice(0, 15);
  return BigInt('0x' + hex60);
})();

export type MigrationState = 'NOT_APPLIED' | 'FULLY_APPLIED' | 'PARTIAL_OR_DRIFTED';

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

/**
 * Pure classifier from a set of boolean postcondition outcomes to a
 * MigrationState. Exported for deterministic unit testing.
 *   all true → FULLY_APPLIED
 *   all false → NOT_APPLIED
 *   mixed → PARTIAL_OR_DRIFTED
 */
export function classifyFromPostconditions(results: boolean[]): MigrationState {
  if (results.length === 0) {
    throw new Error('classifyFromPostconditions: empty postcondition set');
  }
  let trueCount = 0;
  for (const b of results) if (b) trueCount++;
  if (trueCount === results.length) return 'FULLY_APPLIED';
  if (trueCount === 0) return 'NOT_APPLIED';
  return 'PARTIAL_OR_DRIFTED';
}

// ---------------------------------------------------------------------------
// Postcondition primitives. Each returns a boolean and never throws for
// a normal absent-object situation (they use to_regclass / pg_catalog
// lookups rather than casts that would error on missing objects).
// ---------------------------------------------------------------------------

async function pgBool(client: PoolClient, sql: string, params: unknown[] = []): Promise<boolean> {
  const r = await client.query<{ b: boolean }>('SELECT (' + sql + ')::boolean AS b', params);
  return r.rows[0]?.b === true;
}

function tableExists(client: PoolClient, qualified: string): Promise<boolean> {
  return pgBool(client, 'to_regclass($1) IS NOT NULL', [qualified]);
}

function rlsEnabled(client: PoolClient, qualified: string): Promise<boolean> {
  return pgBool(
    client,
    'EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass($1) AND c.relrowsecurity = true)',
    [qualified]
  );
}

function policyExists(
  client: PoolClient,
  schema: string,
  table: string,
  policy: string
): Promise<boolean> {
  return pgBool(
    client,
    'EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = $1 AND tablename = $2 AND policyname = $3)',
    [schema, table, policy]
  );
}

function functionBodyContains(
  client: PoolClient,
  schema: string,
  name: string,
  substring: string
): Promise<boolean> {
  return pgBool(
    client,
    'EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid ' +
      'WHERE n.nspname = $1 AND p.proname = $2 AND p.prosrc LIKE $3)',
    [schema, name, '%' + substring + '%']
  );
}

function roleExists(client: PoolClient, role: string): Promise<boolean> {
  return pgBool(client, 'EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)', [role]);
}

function columnExists(
  client: PoolClient,
  schema: string,
  table: string,
  column: string
): Promise<boolean> {
  return pgBool(
    client,
    'EXISTS (SELECT 1 FROM information_schema.columns ' +
      'WHERE table_schema = $1 AND table_name = $2 AND column_name = $3)',
    [schema, table, column]
  );
}

function constraintExists(
  client: PoolClient,
  qualifiedTable: string,
  name: string
): Promise<boolean> {
  return pgBool(
    client,
    'EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2)',
    [qualifiedTable, name]
  );
}

function indexExists(client: PoolClient, schema: string, name: string): Promise<boolean> {
  return pgBool(
    client,
    'EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2)',
    [schema, name]
  );
}

/**
 * Check that a named constraint exists AND its definition contains a
 * substring. This is stricter than constraintExists and is required when
 * a migration's effect is the constraint's body rather than its name —
 * e.g. migration 010 widens the workflow_kind CHECK, and a matching
 * constraint name from an earlier migration would otherwise be
 * classified as FULLY_APPLIED without the intended effect being present.
 */
function constraintDefinitionContains(
  client: PoolClient,
  qualifiedTable: string,
  name: string,
  substring: string
): Promise<boolean> {
  return pgBool(
    client,
    'EXISTS (SELECT 1 FROM pg_constraint ' +
      'WHERE conrelid = to_regclass($1) AND conname = $2 ' +
      'AND pg_get_constraintdef(oid) LIKE $3)',
    [qualifiedTable, name, '%' + substring + '%']
  );
}

function extensionExists(client: PoolClient, name: string): Promise<boolean> {
  return pgBool(client, 'EXISTS (SELECT 1 FROM pg_extension WHERE extname = $1)', [name]);
}

function roleHasSchemaPrivilege(
  client: PoolClient,
  role: string,
  schema: string,
  privilege: string
): Promise<boolean> {
  // has_schema_privilege() raises "role does not exist" when the role is
  // absent. Guard with a role-existence check so absent-role means
  // "privilege not present" (⇒ migration NOT_APPLIED), not a thrown error.
  return pgBool(
    client,
    'CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN false ' +
      'ELSE has_schema_privilege($1, $2, $3) END',
    [role, schema, privilege]
  );
}

function roleLacksTablePrivilege(
  client: PoolClient,
  role: string,
  qualifiedTable: string,
  privilege: string
): Promise<boolean> {
  // "lacks privilege" = false when the role or table is absent, because
  // an absent role/table means the migration that revoked the privilege
  // has not been applied at all. A nonexistent role must not throw here
  // either — has_table_privilege() raises "role does not exist".
  return pgBool(
    client,
    'CASE ' +
      'WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN false ' +
      'WHEN to_regclass($2) IS NULL THEN false ' +
      'ELSE NOT has_table_privilege($1, $2, $3) END',
    [role, qualifiedTable, privilege]
  );
}

function roleHasTablePrivilege(
  client: PoolClient,
  role: string,
  qualifiedTable: string,
  privilege: string
): Promise<boolean> {
  // Same guard for the positive form.
  return pgBool(
    client,
    'CASE ' +
      'WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN false ' +
      'WHEN to_regclass($2) IS NULL THEN false ' +
      'ELSE has_table_privilege($1, $2, $3) END',
    [role, qualifiedTable, privilege]
  );
}

// ---------------------------------------------------------------------------
// Per-migration classifiers.
//
// Each classifier runs one or more postcondition checks and returns
// NOT_APPLIED, FULLY_APPLIED, or PARTIAL_OR_DRIFTED. The set of checks is
// chosen to distinguish the migration's effects from unrelated state that
// may already exist (e.g. base-schema objects). A missing or wrong detail
// among the checks forces PARTIAL_OR_DRIFTED and fails the run closed.
// ---------------------------------------------------------------------------

async function classify001Base(client: PoolClient): Promise<MigrationState> {
  // V2-H.3G: base schema. Postconditions cover every app-owned base object
  // the later migrations depend on. Deliberately does NOT check the FK to
  // auth.users or the trigger on auth.users: those are conditional on the
  // presence of the auth schema and are absent on a bare pgvector image,
  // where 001 must still be classifiable as FULLY_APPLIED.
  const checks = await Promise.all([
    tableExists(client, 'app.organizations'),
    tableExists(client, 'app.users'),
    tableExists(client, 'app.projects'),
    tableExists(client, 'app.organization_memberships'),
    rlsEnabled(client, 'app.organizations'),
    rlsEnabled(client, 'app.users'),
    rlsEnabled(client, 'app.projects'),
    rlsEnabled(client, 'app.organization_memberships'),
    columnExists(client, 'app', 'users', 'full_name'),
    columnExists(client, 'app', 'users', 'updated_at'),
    columnExists(client, 'app', 'projects', 'description'),
    constraintExists(
      client,
      'app.organization_memberships',
      'organization_memberships_organization_id_user_id_key'
    ),
    constraintExists(
      client,
      'app.organization_memberships',
      'organization_memberships_role_check'
    ),
    functionBodyContains(client, 'app', 'sync_user_from_auth', 'INSERT INTO app.users'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify002Tasks(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    tableExists(client, 'app.tasks'),
    tableExists(client, 'app.workflow_runs'),
    tableExists(client, 'app.outbox_events'),
    rlsEnabled(client, 'app.tasks'),
    rlsEnabled(client, 'app.workflow_runs'),
    rlsEnabled(client, 'app.outbox_events'),
    policyExists(client, 'app', 'tasks', 'task_org_isolation'),
    policyExists(client, 'app', 'workflow_runs', 'workflow_run_org_isolation'),
    policyExists(client, 'app', 'outbox_events', 'outbox_org_isolation'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify003Roles(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    roleExists(client, 'app_user'),
    roleExists(client, 'dispatcher_role'),
    roleHasSchemaPrivilege(client, 'app_user', 'app', 'USAGE'),
    roleHasSchemaPrivilege(client, 'dispatcher_role', 'app', 'USAGE'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify004UserContextRls(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    functionBodyContains(client, 'app', 'current_user_id', 'app.current_user_id'),
    policyExists(client, 'app', 'organization_memberships', 'membership_user_own'),
    policyExists(client, 'app', 'organizations', 'org_member_read'),
    policyExists(client, 'app', 'projects', 'project_member_read'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify005WorkflowKind(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    columnExists(client, 'app', 'tasks', 'workflow_kind'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify006LlmUsage(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    tableExists(client, 'app.llm_usage'),
    rlsEnabled(client, 'app.llm_usage'),
    policyExists(client, 'app', 'llm_usage', 'llm_usage_org_select'),
    policyExists(client, 'app', 'llm_usage', 'llm_usage_org_insert'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify007LlmUsagePrivileges(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    roleLacksTablePrivilege(client, 'app_user', 'app.llm_usage', 'UPDATE'),
    roleLacksTablePrivilege(client, 'app_user', 'app.llm_usage', 'DELETE'),
    roleLacksTablePrivilege(client, 'dispatcher_role', 'app.llm_usage', 'UPDATE'),
    roleLacksTablePrivilege(client, 'dispatcher_role', 'app.llm_usage', 'DELETE'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify008AuditEvents(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    tableExists(client, 'app.audit_events'),
    rlsEnabled(client, 'app.audit_events'),
    policyExists(client, 'app', 'audit_events', 'audit_events_org_select'),
    policyExists(client, 'app', 'audit_events', 'audit_events_org_insert'),
    roleLacksTablePrivilege(client, 'app_user', 'app.audit_events', 'UPDATE'),
    roleLacksTablePrivilege(client, 'app_user', 'app.audit_events', 'DELETE'),
    roleLacksTablePrivilege(client, 'dispatcher_role', 'app.audit_events', 'UPDATE'),
    roleLacksTablePrivilege(client, 'dispatcher_role', 'app.audit_events', 'DELETE'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify009Crm(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    tableExists(client, 'app.accounts'),
    tableExists(client, 'app.leads'),
    tableExists(client, 'app.product_fits'),
    tableExists(client, 'app.outreach_drafts'),
    tableExists(client, 'app.approvals'),
    tableExists(client, 'app.agent_tasks'),
    rlsEnabled(client, 'app.accounts'),
    rlsEnabled(client, 'app.leads'),
    rlsEnabled(client, 'app.product_fits'),
    rlsEnabled(client, 'app.outreach_drafts'),
    rlsEnabled(client, 'app.approvals'),
    rlsEnabled(client, 'app.agent_tasks'),
    policyExists(client, 'app', 'accounts', 'accounts_org_isolation'),
    policyExists(client, 'app', 'leads', 'leads_org_isolation'),
    policyExists(client, 'app', 'product_fits', 'product_fits_org_isolation'),
    policyExists(client, 'app', 'outreach_drafts', 'outreach_drafts_org_isolation'),
    policyExists(client, 'app', 'approvals', 'approvals_org_isolation'),
    policyExists(client, 'app', 'agent_tasks', 'agent_tasks_org_isolation'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify010AgentOrchestrationKind(client: PoolClient): Promise<MigrationState> {
  // V2-H.3F: 010 is a *binary transition*. It widens the existing
  // workflow_kind CHECK to include 'agent_orchestration'. Its single
  // distinguishing postcondition is that widened body.
  //
  // Important subtlety: migration 005 creates the constraint inline on
  // ADD COLUMN, and PostgreSQL auto-names it `tasks_workflow_kind_check`
  // (matching `<table>_<column>_check`). That name therefore exists the
  // moment 005 runs with the *narrow* body. As a result, "constraint
  // name exists" is a postcondition of 005, NOT of 010, and must not be
  // a 010 postcondition — checking it would classify the fresh-bootstrap
  // pre-010 state (005 applied, 010 not yet) as PARTIAL_OR_DRIFTED and
  // break the fresh-install path.
  //
  // 010's own SQL is idempotent (its DO-block drops any workflow_kind
  // CHECK before adding the canonical one). Therefore:
  //   body lacks 'agent_orchestration' → NOT_APPLIED → run 010 → widened
  //   body has  'agent_orchestration' → FULLY_APPLIED → record, no re-run
  // There is no third state to distinguish.
  const checks = await Promise.all([
    constraintDefinitionContains(
      client,
      'app.tasks',
      'tasks_workflow_kind_check',
      'agent_orchestration'
    ),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify011ProductKnowledge(client: PoolClient): Promise<MigrationState> {
  const checks = await Promise.all([
    extensionExists(client, 'vector'),
    tableExists(client, 'app.product_chunks'),
    indexExists(client, 'app', 'idx_product_chunks_product'),
    indexExists(client, 'app', 'idx_product_chunks_section'),
    indexExists(client, 'app', 'idx_product_chunks_embedding'),
    roleHasTablePrivilege(client, 'app_user', 'app.product_chunks', 'SELECT'),
    roleLacksTablePrivilege(client, 'app_user', 'app.product_chunks', 'INSERT'),
    roleHasTablePrivilege(client, 'dispatcher_role', 'app.product_chunks', 'SELECT'),
  ]);
  return classifyFromPostconditions(checks);
}

async function classify012OutreachDraftIdempotency(client: PoolClient): Promise<MigrationState> {
  // V2-H.3F: 012's effect is a UNIQUE constraint on (lead_id, touch_index).
  // Both columns must appear in the constraint definition.
  const checks = await Promise.all([
    constraintDefinitionContains(
      client,
      'app.outreach_drafts',
      'outreach_drafts_lead_touch_unique',
      'lead_id'
    ),
    constraintDefinitionContains(
      client,
      'app.outreach_drafts',
      'outreach_drafts_lead_touch_unique',
      'touch_index'
    ),
  ]);
  return classifyFromPostconditions(checks);
}

const MIGRATION_CLASSIFIERS: Readonly<
  Record<string, (client: PoolClient) => Promise<MigrationState>>
> = Object.freeze({
  '001_base': classify001Base,
  '002_tasks': classify002Tasks,
  '003_roles': classify003Roles,
  '004_user_context_rls': classify004UserContextRls,
  '005_workflow_kind': classify005WorkflowKind,
  '006_llm_usage': classify006LlmUsage,
  '007_llm_usage_privileges': classify007LlmUsagePrivileges,
  '008_audit_events': classify008AuditEvents,
  '009_crm': classify009Crm,
  '010_agent_orchestration_kind': classify010AgentOrchestrationKind,
  '011_product_knowledge': classify011ProductKnowledge,
  '012_outreach_draft_idempotency': classify012OutreachDraftIdempotency,
});

export async function classifyMigrationState(
  client: PoolClient,
  version: string
): Promise<MigrationState> {
  const fn = MIGRATION_CLASSIFIERS[version];
  if (!fn) {
    throw new Error(
      'No classifier defined for migration "' + version + '". ' +
      'Refusing to proceed without a deterministic state classification.'
    );
  }
  return fn(client);
}

export function classifierSupportedVersions(): readonly string[] {
  return Object.keys(MIGRATION_CLASSIFIERS).sort();
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const MIGRATION_FILENAME_RE = /^(\d{3})_([A-Za-z0-9_]+)\.sql$/;

export function parseMigrationFilename(
  filename: string
): { prefix: number; version: string } | null {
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
  const parsed: Array<{ prefix: number; version: string; filename: string; fullPath: string }> = [];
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

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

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

      // Drift detection runs before any migration SQL executes.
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

        // V2-H.3F: state classification, not sentinel + duplicate-swallow.
        // This is what makes ledgerless bootstrap safe: partial or drifted
        // state is detected and causes a fail-closed error, while fully
        // applied state is recorded without re-execution.
        const state = await classifyMigrationState(client, m.version);

        if (state === 'FULLY_APPLIED') {
          await insertLedgerRow(client, m.version, m.checksum);
          result.bootstrapped.push(m.version);
          continue;
        }

        if (state === 'PARTIAL_OR_DRIFTED') {
          throw new Error(
            'Migration "' + m.version + '" is in a PARTIAL_OR_DRIFTED state: ' +
            'some of its postconditions are present but others are missing or incorrect. ' +
            'Refusing to auto-execute or auto-record. Manual reconciliation is required.'
          );
        }

        // NOT_APPLIED: execute the migration SQL as a single batch. Any
        // error propagates and rolls back the whole run. No duplicate-
        // error swallowing.
        await client.query(m.sql);
        await insertLedgerRow(client, m.version, m.checksum);
        result.applied.push(m.version);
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
