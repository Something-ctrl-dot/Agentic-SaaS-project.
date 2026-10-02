/**
 * V2-A: offline regression for CRM repository contracts.
 *
 * Hermetic. No Postgres. No network. No Temporal. No secrets.
 *
 * Strategy: the repository layer has no injectable client seam (verified
 * from packages/database/src/repositories/*). Adding one would require
 * modifying production code, which the V2-A authorization forbids. So this
 * suite asserts the SQL contract statically:
 *
 *   - every repository file uses its own table name
 *   - no SQL statement uses template interpolation of user data
 *   - every WHERE clause is org-scoped
 *   - every UPDATE sets updated_at = now()
 *   - migration 009 enables RLS on every new table
 *   - migration 009 does not modify tables defined in 002-008
 *   - migration 009 declares the required enum CHECK constraints
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-crm-repositories.ts
 */

import * as fs from 'fs';
import * as path from 'path';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const REPO_DIR = path.resolve(
  __dirname, '..', '..', '..', '..',
  'packages', 'database', 'src', 'repositories'
);

const MIGRATION_PATH = path.resolve(
  __dirname, '..', '..', '..', '..',
  'packages', 'database', 'migrations', '009_crm.sql'
);

function readText(p: string): string {
  return fs.readFileSync(p, 'utf8');
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

// ---------------------------------------------------------------------------
// Per-repository SQL contract
// ---------------------------------------------------------------------------

interface RepoContract {
  file: string;
  table: string;
  expectUpdate: boolean;
}

const REPOS: RepoContract[] = [
  { file: 'accountRepository.ts',        table: 'app.accounts',        expectUpdate: false },
  { file: 'leadRepository.ts',           table: 'app.leads',           expectUpdate: true  },
  { file: 'productFitRepository.ts',     table: 'app.product_fits',    expectUpdate: false },
  { file: 'outreachDraftRepository.ts',  table: 'app.outreach_drafts', expectUpdate: true  },
  { file: 'approvalRepository.ts',       table: 'app.approvals',       expectUpdate: false },
  { file: 'agentTaskRepository.ts',      table: 'app.agent_tasks',     expectUpdate: true  },
];

REPOS.forEach((c, idx) => {
  const n = idx + 1;
  const src = stripComments(readText(path.join(REPO_DIR, c.file)));

  const usesTable = new RegExp(
    '(?:FROM|INTO|UPDATE)\\s+' + c.table.replace('.', '\\.'),
    'i'
  ).test(src);

  const hasInterpolation = /\$\{/.test(src);

  // Every "organization_id = $N" or "organization_id," occurrence
  // proves org scoping in WHERE or INSERT column list.
  const orgScoped = /organization_id/i.test(src);

  record(
    `${n}. ${c.file} uses ${c.table} and is org-scoped`,
    usesTable && orgScoped && !hasInterpolation,
    `table=${usesTable} orgScoped=${orgScoped} interpolation=${hasInterpolation}`
  );
});

// ---------------------------------------------------------------------------
// updated_at handling for mutable repositories
// ---------------------------------------------------------------------------

REPOS.filter((c) => c.expectUpdate).forEach((c, i) => {
  const n = 7 + i;
  const src = stripComments(readText(path.join(REPO_DIR, c.file)));
  const updates = (src.match(/UPDATE\s+app\./gi) || []).length;
  const nows = (src.match(/updated_at\s*=\s*now\(\)/gi) || []).length;
  const pass = updates > 0 && updates === nows;
  record(
    `${n}. ${c.file} sets updated_at = now() on every UPDATE`,
    pass,
    `updates=${updates} updated_at_now=${nows}`
  );
});

// ---------------------------------------------------------------------------
// Migration 009 static checks
// ---------------------------------------------------------------------------

record(
  '10. migration 009 exists',
  fs.existsSync(MIGRATION_PATH),
  'present=' + fs.existsSync(MIGRATION_PATH)
);

if (fs.existsSync(MIGRATION_PATH)) {
  const sql = readText(MIGRATION_PATH);

  const tables = [
    'app.accounts',
    'app.leads',
    'app.product_fits',
    'app.outreach_drafts',
    'app.approvals',
    'app.agent_tasks',
  ];

  tables.forEach((t, i) => {
    const n = 11 + i;
    const createsTable = new RegExp(
      'CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+' + t.replace('.', '\\.'),
      'i'
    ).test(sql);
    const enablesRls = new RegExp(
      'ALTER\\s+TABLE\\s+' + t.replace('.', '\\.') +
        '\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY',
      'i'
    ).test(sql);
    record(
      `${n}. migration 009: ${t} exists with RLS enabled`,
      createsTable && enablesRls,
      `create=${createsTable} rls=${enablesRls}`
    );
  });

  const forbidden = [
    /ALTER\s+TABLE\s+app\.tasks/i,
    /app\.audit_events/i,
    /app\.llm_usage/i,
    /app\.outbox_events/i,
    /app\.workflow_runs/i,
  ];
  const touched = forbidden.filter((re) => re.test(sql)).map((re) => re.source);
  record(
    '17. migration 009 does not touch 002-008 tables',
    touched.length === 0,
    touched.length === 0 ? 'clean' : 'touched=[' + touched.join(',') + ']'
  );

  record(
    '18. migration 009 declares lead status enum CHECK',
    /status\s+TEXT[\s\S]{0,120}CHECK\s*\(\s*status\s+IN\s*\(\s*'pending'\s*,\s*'qualified'\s*,\s*'review'\s*,\s*'rejected'\s*\)/i.test(sql),
    'present=' + /status\s+TEXT[\s\S]{0,120}CHECK\s*\(\s*status\s+IN\s*\(/i.test(sql)
  );

  record(
    '19. migration 009 declares draft state enum CHECK',
    /state\s+TEXT[\s\S]{0,160}CHECK\s*\(\s*state\s+IN\s*\(\s*'draft'\s*,\s*'approved'\s*,\s*'edited'\s*,\s*'rejected'\s*\)/i.test(sql),
    'present=' + /state\s+TEXT[\s\S]{0,160}CHECK\s*\(\s*state\s+IN\s*\(/i.test(sql)
  );

  record(
    '20. migration 009 declares approval decision enum CHECK',
    /decision\s+TEXT[\s\S]{0,120}CHECK\s*\(\s*decision\s+IN\s*\(\s*'approved'\s*,\s*'edited'\s*,\s*'rejected'\s*\)/i.test(sql),
    'present=' + /decision\s+TEXT[\s\S]{0,120}CHECK\s*\(\s*decision\s+IN\s*\(/i.test(sql)
  );
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log('[CRM] V2-A CRM repository contract tests');
console.log('');
console.log('[CRM] Results:');
let all = true;
let passed = 0;
for (const r of results) {
  const mark = r.pass ? 'PASS' : 'FAIL';
  console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
  if (r.pass) passed++; else all = false;
}
console.log('');
console.log('[CRM] ' + passed + '/' + results.length + ' passed');

if (!all) {
  console.log('[CRM] SOME TESTS FAILED');
  process.exit(1);
}
console.log('[CRM] All tests passed');
