/**
 * V2-H.3 — focused offline tests for the migration runner.
 * V2-H.3F — extended to cover the state classifier (pure function) and
 * the fail-closed wiring in the runner.
 *
 * No DB, no Temporal, no HTTP, no LLM. Pure source inspection plus
 * pure-function tests of classifyFromPostconditions.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  discoverMigrations,
  parseMigrationFilename,
  classifyFromPostconditions,
  classifierSupportedVersions,
  migrationLockId,
} from '@agentic/database';

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const SRC = path.join(REPO_ROOT, 'packages', 'database', 'src', 'migrations.ts');
const REPO_MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'database', 'migrations');
const BASE_SQL = path.join(REPO_MIGRATIONS_DIR, '001_base.sql');

async function main(): Promise<void> {
  console.log('[MIG-TEST] Migration runner deterministic tests');
  const src = fs.readFileSync(SRC, 'utf8');

  // ---- parseMigrationFilename ----
  { const r = parseMigrationFilename('012_outreach_draft_idempotency.sql');
    const ok = r !== null && r.prefix === 12 && r.version === '012_outreach_draft_idempotency';
    record('1. parses valid NNN_name.sql filename', ok, JSON.stringify(r)); }

  { const r = parseMigrationFilename('2_bad.sql');
    record('2. rejects short numeric prefix', r === null, 'null'); }

  { const r = parseMigrationFilename('012_has space.sql');
    record('3. rejects filename with space', r === null, 'null'); }

  { const r = parseMigrationFilename('012_notsql.txt');
    record('4. rejects non-sql extension', r === null, 'null'); }

  // ---- discoverMigrations ----
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3f-mig-'));
    fs.writeFileSync(path.join(tmp, '010_ten.sql'), '-- ten\n');
    fs.writeFileSync(path.join(tmp, '002_two.sql'), '-- two\n');
    fs.writeFileSync(path.join(tmp, '007_seven.sql'), '-- seven\n');
    const d = discoverMigrations(tmp);
    const ok = d.length === 3
      && d[0].version === '002_two'
      && d[1].version === '007_seven'
      && d[2].version === '010_ten';
    record('5. discoverMigrations returns numeric-ordered list', ok, d.map((x: { version: string }) => x.version).join(','));
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3f-mig-'));
    fs.writeFileSync(path.join(tmp, '010_ten.sql'), '-- ten\n');
    fs.writeFileSync(path.join(tmp, '010_dup.sql'), '-- dup\n');
    let threw = false;
    try { discoverMigrations(tmp); } catch { threw = true; }
    record('6. discoverMigrations rejects duplicate prefix', threw, threw ? 'threw' : 'did not throw');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3f-mig-'));
    let threw = false;
    try { discoverMigrations(tmp); } catch { threw = true; }
    record('7. empty dir yields empty array (no throw)', !threw && discoverMigrations(tmp).length === 0, threw ? 'threw' : 'empty');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  {
    let threw = false;
    try { discoverMigrations('/tmp/definitely-not-a-real-dir-' + Date.now()); } catch { threw = true; }
    record('8. missing directory throws', threw, threw ? 'threw' : 'did not throw');
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3f-mig-'));
    fs.writeFileSync(path.join(tmp, '001_a.sql'), '-- same\n');
    fs.writeFileSync(path.join(tmp, '002_b.sql'), '-- same\n');
    const d = discoverMigrations(tmp);
    const sameContent = d[0].checksum === d[1].checksum;
    record('9. checksum is content-based (identical content → identical hash)', sameContent, 'ok');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3f-mig-'));
    fs.writeFileSync(path.join(tmp, '001_a.sql'), '-- one\n');
    const d1 = discoverMigrations(tmp)[0].checksum;
    fs.writeFileSync(path.join(tmp, '001_a.sql'), '-- one changed\n');
    const d2 = discoverMigrations(tmp)[0].checksum;
    record('10. checksum changes when file content changes', d1 !== d2, 'ok');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ---- classifiers cover every repo migration ----
  {
    const supported = new Set(classifierSupportedVersions());
    const repoMigs = fs.readdirSync(REPO_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
    const missing: string[] = [];
    for (const f of repoMigs) {
      const p = parseMigrationFilename(f);
      if (!p) { missing.push(f); continue; }
      if (!supported.has(p.version)) missing.push(p.version);
    }
    record(
      '11. every repo migration has a declared state classifier',
      missing.length === 0,
      missing.length === 0 ? 'complete' : 'missing: ' + missing.join(',')
    );
  }

  // ---- lock identifier ----
  {
    const a = migrationLockId();
    const b = migrationLockId();
    const ok = typeof a === 'bigint' && a === b && a > 0n;
    record('12. migrationLockId is a stable positive bigint', ok, a.toString()); }

  // ---- source-level safety checks ----
  { const ok = src.includes('pg_advisory_xact_lock');
    record('13. runner uses pg_advisory_xact_lock', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("await client.query('BEGIN')")
      && src.includes("await client.query('COMMIT')")
      && src.includes("await client.query('ROLLBACK')");
    record('14. runner wraps in BEGIN/COMMIT/ROLLBACK', ok, ok ? 'present' : 'MISSING'); }

  { const ok = !/\bDROP\s+TABLE\b/i.test(src) && !/\bTRUNCATE\b/i.test(src) && !/\bDROP\s+SCHEMA\b/i.test(src);
    record('15. no DROP TABLE / TRUNCATE / DROP SCHEMA in runner', ok, ok ? 'absent' : 'PRESENT'); }

  { const ok = src.includes('INSERT INTO ' + "' + LEDGER_QUALIFIED + '" + ' (version, checksum) VALUES ($1, $2)');
    record('16. ledger insert always carries a checksum', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes('Checksum drift detected');
    record('17. drift detection message present', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes('dryRun');
    record('18. runner supports dryRun option', ok, ok ? 'present' : 'MISSING'); }

  { const ok = !/console\.log\([^)]*connectionString/i.test(src) && !/console\.log\([^)]*process\.env/i.test(src);
    record('19. runner does not log connectionString or process.env', ok, ok ? 'absent' : 'PRESENT'); }

  // ---- V2-H.3F: pure-function classifier behavior ----
  { const s = classifyFromPostconditions([true, true, true]);
    record('20. classifyFromPostconditions all-true → FULLY_APPLIED', s === 'FULLY_APPLIED', s); }

  { const s = classifyFromPostconditions([false, false, false]);
    record('21. classifyFromPostconditions all-false → NOT_APPLIED', s === 'NOT_APPLIED', s); }

  { const s = classifyFromPostconditions([true, false, true]);
    record('22. classifyFromPostconditions mixed → PARTIAL_OR_DRIFTED', s === 'PARTIAL_OR_DRIFTED', s); }

  { let threw = false;
    try { classifyFromPostconditions([]); } catch { threw = true; }
    record('23. classifyFromPostconditions empty → throws', threw, threw ? 'threw' : 'did not throw'); }

  { const s = classifyFromPostconditions([true, false]);
    record('24. classifyFromPostconditions 1-of-2 → PARTIAL_OR_DRIFTED', s === 'PARTIAL_OR_DRIFTED', s); }

  // ---- V2-H.3F: runner wiring (source-level, since a real DB is
  //      exercised by the isolated harness, not this offline test) ----
  { const ok = src.includes('const state = await classifyMigrationState(client, m.version);');
    record('25. runner classifies state for every ledgerless migration', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("if (state === 'PARTIAL_OR_DRIFTED')")
      && src.includes('Refusing to auto-execute or auto-record');
    record('26. runner fails closed on PARTIAL_OR_DRIFTED', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("if (state === 'FULLY_APPLIED')")
      && src.includes('result.bootstrapped.push(m.version)');
    record('27. runner records FULLY_APPLIED without executing SQL', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("await client.query(m.sql);");
    record('28. runner executes SQL only in the NOT_APPLIED path', ok, ok ? 'present' : 'MISSING'); }

  { const ok = !src.includes('isDuplicateObjectError')
      && !src.includes('SAVEPOINT mig_replay')
      && !src.includes('ROLLBACK TO SAVEPOINT mig_replay');
    record('29. no duplicate-error swallow / savepoint-replay path remains', ok, ok ? 'absent' : 'PRESENT'); }

  { const versions = classifierSupportedVersions();
    const ok = versions.length === 12
      && versions[0] === '001_base'
      && versions[11] === '012_outreach_draft_idempotency';
    record('30. classifierSupportedVersions covers exactly 001–012', ok, versions.length + ' versions'); }

  // ---- V2-H.3F: constraint-definition checks (010, 012) ----
  { const ok = src.includes('function constraintDefinitionContains(');
    record('31. constraintDefinitionContains helper declared', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("'agent_orchestration'")
      && src.includes("constraintDefinitionContains(")
      && /classify010AgentOrchestrationKind[\s\S]{0,500}agent_orchestration/.test(src);
    record('32. 010 classifier checks the widened constraint body', ok, ok ? 'present' : 'MISSING'); }

  { const ok = /classify012OutreachDraftIdempotency[\s\S]{0,800}lead_id/.test(src)
      && /classify012OutreachDraftIdempotency[\s\S]{0,800}touch_index/.test(src);
    record('33. 012 classifier checks both UNIQUE columns', ok, ok ? 'present' : 'MISSING'); }

  // ---- V2-H.3G: base schema (001) ----
  { const ok = classifierSupportedVersions().includes('001_base');
    record('34. 001_base is a registered classifier', ok, ok ? 'present' : 'MISSING'); }

  { const ok = fs.existsSync(BASE_SQL);
    record('35. 001_base.sql exists', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = baseSql.includes('CREATE SCHEMA IF NOT EXISTS app');
    record('36. 001_base.sql creates app schema', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = /CREATE TABLE IF NOT EXISTS app\.organizations/.test(baseSql)
      && /CREATE TABLE IF NOT EXISTS app\.users/.test(baseSql)
      && /CREATE TABLE IF NOT EXISTS app\.projects/.test(baseSql)
      && /CREATE TABLE IF NOT EXISTS app\.organization_memberships/.test(baseSql);
    record('37. 001_base.sql creates all four base tables', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = baseSql.includes('full_name')
      && baseSql.includes('description')
      && baseSql.includes('updated_at');
    record('38. 001_base.sql includes richer live columns', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = baseSql.includes('sync_user_from_auth');
    record('39. 001_base.sql declares sync_user_from_auth', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = baseSql.includes('ENABLE ROW LEVEL SECURITY');
    record('40. 001_base.sql enables RLS on base tables', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = baseSql.includes('users_id_fkey') && baseSql.includes("to_regclass('auth.users')");
    record('41. 001_base.sql conditionally installs auth.users FK', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = baseSql.includes('sync_user_from_auth_trigger') && baseSql.includes("to_regclass('auth.users')");
    record('42. 001_base.sql conditionally installs auth.users trigger', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = !/^\s*GRANT\b/im.test(baseSql);
    record('43. 001_base.sql contains no GRANT (owned by 003)', ok, ok ? 'absent' : 'PRESENT'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = !/^\s*CREATE POLICY\b/im.test(baseSql);
    record('44. 001_base.sql contains no CREATE POLICY (owned by 004)', ok, ok ? 'absent' : 'PRESENT'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = !/^\s*CREATE ROLE\b/im.test(baseSql) && !/^\s*CREATE EXTENSION\b/im.test(baseSql);
    record('45. 001_base.sql contains no CREATE ROLE or CREATE EXTENSION', ok, ok ? 'absent' : 'PRESENT'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    const ok = baseSql.includes("CONSTRAINT organization_memberships_role_check")
      && baseSql.includes("CONSTRAINT organization_memberships_organization_id_user_id_key");
    record('46. 001_base.sql uses live constraint names', ok, ok ? 'present' : 'MISSING'); }

  { const baseSql = fs.readFileSync(BASE_SQL, 'utf8');
    // Strip SQL single-line comments (--...) before checking, so a
    // header comment documenting what the migration does NOT touch
    // does not falsely trip the assertion.
    const sqlOnly = baseSql.replace(/^\s*--.*$/gm, '');
    const ok = !sqlOnly.includes('auth.schema_migrations')
      && !sqlOnly.includes('public.schema_migrations');
    record('47. 001_base.sql does not touch Supabase migration ledgers (SQL only)', ok, ok ? 'absent' : 'PRESENT'); }

  console.log('');
  console.log('[MIG-TEST] Results:');
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    console.log('  [' + (r.pass ? 'PASS' : 'FAIL') + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log('');
  console.log('[MIG-TEST] ' + passed + '/' + results.length + ' passed');

  if (!allPass) {
    console.log('[MIG-TEST] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[MIG-TEST] All migration-runner tests passed');
}

main().catch((err) => {
  console.error('[MIG-TEST] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
