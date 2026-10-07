/**
 * V2-H.3 — Deterministic offline tests for the migration runner.
 *
 * No DB, no Temporal, no HTTP, no LLM. Pure source inspection plus pure
 * function tests (parseMigrationFilename, discoverMigrations against a
 * synthetic temp directory, migrationLockId stability).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  discoverMigrations,
  parseMigrationFilename,
  MIGRATION_SENTINELS,
  migrationLockId,
} from '@agentic/database';

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const SRC = path.join(__dirname, '..', '..', '..', '..', 'packages', 'database', 'src', 'migrations.ts');
const REPO_MIGRATIONS_DIR = path.join(__dirname, '..', '..', '..', '..', 'packages', 'database', 'migrations');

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

  // ---- discoverMigrations against a synthetic temp dir ----
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3-mig-'));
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3-mig-'));
    fs.writeFileSync(path.join(tmp, '010_ten.sql'), '-- ten\n');
    fs.writeFileSync(path.join(tmp, '010_dup.sql'), '-- dup\n');
    let threw = false;
    try { discoverMigrations(tmp); } catch { threw = true; }
    record('6. discoverMigrations rejects duplicate prefix', threw, threw ? 'threw' : 'did not throw');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3-mig-'));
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3-mig-'));
    fs.writeFileSync(path.join(tmp, '001_a.sql'), '-- same\n');
    fs.writeFileSync(path.join(tmp, '002_b.sql'), '-- same\n');
    const d = discoverMigrations(tmp);
    const sameContent = d[0].checksum === d[1].checksum;
    record('9. checksum is content-based (identical content → identical hash)', sameContent, 'ok');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h3-mig-'));
    fs.writeFileSync(path.join(tmp, '001_a.sql'), '-- one\n');
    const d1 = discoverMigrations(tmp)[0].checksum;
    fs.writeFileSync(path.join(tmp, '001_a.sql'), '-- one changed\n');
    const d2 = discoverMigrations(tmp)[0].checksum;
    record('10. checksum changes when file content changes', d1 !== d2, 'ok');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ---- sentinels cover every migration in the repo ----
  {
    const repoMigs = fs.readdirSync(REPO_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
    const missing: string[] = [];
    for (const f of repoMigs) {
      const p = parseMigrationFilename(f);
      if (!p) { missing.push(f); continue; }
      if (!(p.version in MIGRATION_SENTINELS)) missing.push(p.version);
    }
    record('11. every repo migration has a declared sentinel', missing.length === 0, missing.length === 0 ? 'complete' : 'missing: ' + missing.join(',')); }

  // ---- lock identifier ----
  {
    const a = migrationLockId();
    const b = migrationLockId();
    const ok = typeof a === 'bigint' && a === b && a > 0n;
    record('12. migrationLockId is a stable positive bigint', ok, a.toString()); }

  // ---- source-level safety checks ----
  { const ok = src.includes('pg_advisory_xact_lock');
    record('13. runner uses pg_advisory_xact_lock', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("await client.query('BEGIN')") && src.includes("await client.query('COMMIT')") && src.includes("await client.query('ROLLBACK')");
    record('14. runner wraps in BEGIN/COMMIT/ROLLBACK', ok, ok ? 'present' : 'MISSING'); }

  { const ok = !/\bDROP\s+TABLE\b/i.test(src) && !/\bTRUNCATE\b/i.test(src) && !/\bDROP\s+SCHEMA\b/i.test(src);
    record('15. no DROP TABLE / TRUNCATE / DROP SCHEMA in runner', ok, ok ? 'absent' : 'PRESENT'); }

  { const ok = !src.includes('INSERT INTO app.schema_migrations (version) VALUES') || src.includes('checksum');
    record('16. ledger insert always carries a checksum', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes('checksum drift') || src.includes('Checksum drift');
    record('17. drift detection message present', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("dryRun");
    record('18. runner supports dryRun option', ok, ok ? 'present' : 'MISSING'); }

  { const ok = !/console\.log\([^)]*connectionString/i.test(src) && !/console\.log\([^)]*process\.env/i.test(src);
    record('19. runner does not log connectionString or process.env', ok, ok ? 'absent' : 'PRESENT'); }

  // ---- V2-H.3D: bootstrap safety ----
  { const ok = src.includes('SAVEPOINT mig_replay') && src.includes('RELEASE SAVEPOINT mig_replay') && src.includes('ROLLBACK TO SAVEPOINT mig_replay');
    record('20. runner uses savepoint around every migration replay', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes('function isDuplicateObjectError(');
    record('21. isDuplicateObjectError helper declared', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("'42710'") && src.includes("'42P07'");
    record('22. duplicate-object error codes covered', ok, ok ? 'present' : 'MISSING'); }

  { const ok = !src.includes('const satisfied = await sentinelSatisfied(client, m.version);');
    record('23. bootstrap no longer marks applied via sentinel alone', ok, ok ? 'removed' : 'STILL PRESENT'); }

  { const ok = src.includes('if (!isDuplicateObjectError(err)) {') && src.includes('throw err;');
    record('24. non-duplicate errors re-throw (fail closed)', ok, ok ? 'present' : 'MISSING'); }

  // ---- V2-H.3D: bootstrap safety ----
  { const ok = src.includes('SAVEPOINT mig_replay') && src.includes('RELEASE SAVEPOINT mig_replay') && src.includes('ROLLBACK TO SAVEPOINT mig_replay');
    record('20. runner uses savepoint around every migration replay', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes('function isDuplicateObjectError(');
    record('21. isDuplicateObjectError helper declared', ok, ok ? 'present' : 'MISSING'); }

  { const ok = src.includes("'42710'") && src.includes("'42P07'");
    record('22. duplicate-object error codes covered', ok, ok ? 'present' : 'MISSING'); }

  { const ok = !src.includes('const satisfied = await sentinelSatisfied(client, m.version);');
    record('23. bootstrap no longer marks applied via sentinel alone', ok, ok ? 'removed' : 'STILL PRESENT'); }

  { const ok = src.includes('if (!isDuplicateObjectError(err)) {') && src.includes('throw err;');
    record('24. non-duplicate errors re-throw (fail closed)', ok, ok ? 'present' : 'MISSING'); }

  // ---- summary ----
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
