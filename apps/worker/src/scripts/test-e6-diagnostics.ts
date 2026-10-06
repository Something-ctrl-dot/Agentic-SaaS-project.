/**
 * V2-G.8 / E6 — Offline tests for the pure runtime precondition classifier.
 *
 * Pure. No network. No database. No Temporal. No provider. No .env reads.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e6-diagnostics.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import {
  classifyDiagnostic,
  formatDiagnosticReport,
  type DiagnosticInput,
} from './e6-diagnostics';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function makeInput(overrides: Partial<DiagnosticInput> = {}): DiagnosticInput {
  const base: DiagnosticInput = {
    env: [
      { name: 'DATABASE_URL_SUPERUSER', category: 'REQUIRED', present: true },
      { name: 'DATABASE_URL', category: 'REQUIRED', present: true },
      { name: 'DATABASE_URL_DISPATCHER', category: 'REQUIRED', present: true },
      { name: 'NEXT_URL', category: 'DEFAULTED', present: false },
      { name: 'TEMPORAL_ADDRESS', category: 'DEFAULTED', present: false },
      { name: 'TASK_QUEUE', category: 'DEFAULTED', present: false },
      { name: 'LLM_PROVIDER', category: 'DEFAULTED', present: true },
      { name: 'SEARCH_PROVIDER', category: 'DEFAULTED', present: true },
      { name: 'SEARXNG_URL', category: 'CONDITIONAL', present: true },
      { name: 'VERIFY_BRIEF_MIN_SUPPORTED_RATIO', category: 'OPTIONAL', present: false },
      { name: 'VERIFY_BRIEF_REJECT_ON_CONTRADICTION', category: 'OPTIONAL', present: false },
    ],
    tcp: [
      { name: 'Next.js', target: 'localhost:3000', status: 'PASS' },
      { name: 'Postgres', target: 'localhost:5432', status: 'PASS' },
      { name: 'Temporal server', target: 'localhost:7233', status: 'PASS' },
    ],
    http: [
      { name: 'Web health', target: 'http://localhost:3000/api/health', status: 'PASS' },
    ],
    provider: [
      { name: 'LLM provider readiness', target: 'ollama', status: 'NOT_VERIFIED' },
      { name: 'Search provider readiness', target: 'searxng', status: 'NOT_VERIFIED' },
    ],
  };
  return { ...base, ...overrides };
}

function withEnvPresent(
  input: DiagnosticInput,
  name: string,
  present: boolean
): DiagnosticInput {
  return {
    ...input,
    env: input.env.map((e) => (e.name === name ? { ...e, present } : e)),
  };
}

async function main(): Promise<void> {
  console.log('[E6] Runtime precondition diagnostic tests');

  // 1. Fully healthy → READY
  {
    const r = classifyDiagnostic(makeInput());
    record(
      '1. fully healthy input → READY',
      r.verdict === 'READY' && r.blockers.length === 0,
      `verdict=${r.verdict} blockers=${r.blockers.length}`
    );
  }

  // 2. Missing DATABASE_URL_SUPERUSER → BLOCKED
  {
    const input = withEnvPresent(makeInput(), 'DATABASE_URL_SUPERUSER', false);
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' &&
      r.blockers.some((b) => b.includes('DATABASE_URL_SUPERUSER'));
    record(
      '2. missing DATABASE_URL_SUPERUSER → BLOCKED',
      ok,
      `verdict=${r.verdict} blockers=${r.blockers.join(',')}`
    );
  }

  // 3. Missing DATABASE_URL → BLOCKED
  {
    const input = withEnvPresent(makeInput(), 'DATABASE_URL', false);
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' &&
      r.blockers.some((b) => b.includes('DATABASE_URL:')) &&
      r.blockers.some((b) => b.startsWith('env:DATABASE_URL:'));
    record(
      '3. missing DATABASE_URL → BLOCKED',
      ok,
      `verdict=${r.verdict} blockers=${r.blockers.join(',')}`
    );
  }

  // 4. Missing DATABASE_URL_DISPATCHER → BLOCKED
  {
    const input = withEnvPresent(makeInput(), 'DATABASE_URL_DISPATCHER', false);
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' &&
      r.blockers.some((b) => b.includes('DATABASE_URL_DISPATCHER'));
    record(
      '4. missing DATABASE_URL_DISPATCHER → BLOCKED',
      ok,
      `verdict=${r.verdict}`
    );
  }

  // 5. Missing active provider credential → BLOCKED
  {
    const input = withEnvPresent(makeInput(), 'SEARXNG_URL', false);
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' &&
      r.blockers.some((b) => b.includes('SEARXNG_URL'));
    record(
      '5. missing active provider credential → BLOCKED',
      ok,
      `verdict=${r.verdict} blockers=${r.blockers.join(',')}`
    );
  }

  // 6. Missing optional VERIFY_BRIEF_* → not blocked
  {
    const input = makeInput();
    // Both optional vars are already present:false in the base fixture
    const r = classifyDiagnostic(input);
    const optionalMissing = r.env.filter(
      (e) => e.category === 'OPTIONAL' && e.status === 'MISSING_OPTIONAL'
    );
    const ok =
      r.verdict === 'READY' &&
      optionalMissing.length === 2 &&
      optionalMissing.every((e) => !e.blocking);
    record(
      '6. missing optional VERIFY_BRIEF_* → not blocked',
      ok,
      `verdict=${r.verdict} optionalMissing=${optionalMissing.length}`
    );
  }

  // 7. DEFAULTED values → not blocked
  {
    const input = makeInput();
    const defaulted = r7(input);
    function r7(i: DiagnosticInput) {
      return classifyDiagnostic(i).env.filter(
        (e) => e.category === 'DEFAULTED'
      );
    }
    const r = classifyDiagnostic(input);
    const allNonBlocking = defaulted.every((e) => !e.blocking);
    const ok = r.verdict === 'READY' && allNonBlocking && defaulted.length > 0;
    record(
      '7. DEFAULTED values → not blocked',
      ok,
      `verdict=${r.verdict} defaulted=${defaulted.length} blocking=${defaulted.filter((e) => e.blocking).length}`
    );
  }

  // 8. TCP 3000 failure → BLOCKED
  {
    const input = makeInput({
      tcp: [
        { name: 'Next.js', target: 'localhost:3000', status: 'FAIL' },
        { name: 'Postgres', target: 'localhost:5432', status: 'PASS' },
        { name: 'Temporal server', target: 'localhost:7233', status: 'PASS' },
      ],
    });
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' && r.blockers.some((b) => b.startsWith('tcp:localhost:3000'));
    record('8. TCP 3000 failure → BLOCKED', ok, `verdict=${r.verdict}`);
  }

  // 9. TCP 5432 failure → BLOCKED
  {
    const input = makeInput({
      tcp: [
        { name: 'Next.js', target: 'localhost:3000', status: 'PASS' },
        { name: 'Postgres', target: 'localhost:5432', status: 'FAIL' },
        { name: 'Temporal server', target: 'localhost:7233', status: 'PASS' },
      ],
    });
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' && r.blockers.some((b) => b.startsWith('tcp:localhost:5432'));
    record('9. TCP 5432 failure → BLOCKED', ok, `verdict=${r.verdict}`);
  }

  // 10. TCP 7233 failure → BLOCKED
  {
    const input = makeInput({
      tcp: [
        { name: 'Next.js', target: 'localhost:3000', status: 'PASS' },
        { name: 'Postgres', target: 'localhost:5432', status: 'PASS' },
        { name: 'Temporal server', target: 'localhost:7233', status: 'FAIL' },
      ],
    });
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' && r.blockers.some((b) => b.startsWith('tcp:localhost:7233'));
    record('10. TCP 7233 failure → BLOCKED', ok, `verdict=${r.verdict}`);
  }

  // 11. HTTP health failure → BLOCKED
  {
    const input = makeInput({
      http: [
        { name: 'Web health', target: 'http://localhost:3000/api/health', status: 'FAIL' },
      ],
    });
    const r = classifyDiagnostic(input);
    const ok =
      r.verdict === 'BLOCKED' && r.blockers.some((b) => b.startsWith('http:'));
    record('11. HTTP health failure → BLOCKED', ok, `verdict=${r.verdict}`);
  }

  // 12. Provider NOT_VERIFIED → not a hard failure
  {
    const input = makeInput();
    const r = classifyDiagnostic(input);
    const notVerified = r.provider.filter((p) => p.status === 'NOT_VERIFIED');
    const ok =
      r.verdict === 'READY' &&
      notVerified.length === r.provider.length &&
      notVerified.every((p) => !p.blocking);
    record(
      '12. provider NOT_VERIFIED does not block READY',
      ok,
      `verdict=${r.verdict} notVerified=${notVerified.length}`
    );
  }

  // 13. Credentials in target URL are redacted
  {
    const input = makeInput({
      http: [
        {
          name: 'Web health',
          target: 'http://user:hunter2@localhost:3000/api/health',
          status: 'FAIL',
        },
      ],
    });
    const r = classifyDiagnostic(input);
    const report = formatDiagnosticReport(r);
    const leaked = report.includes('hunter2') || report.includes('user:');
    record(
      '13. credential-bearing target is redacted',
      !leaked,
      leaked ? 'LEAKED' : 'redacted'
    );
  }

  // 14. Determinism: same input twice → identical output
  {
    const input = makeInput();
    const a = JSON.stringify(classifyDiagnostic(input));
    const b = JSON.stringify(classifyDiagnostic(input));
    const reportA = formatDiagnosticReport(classifyDiagnostic(input));
    const reportB = formatDiagnosticReport(classifyDiagnostic(input));
    const ok = a === b && reportA === reportB;
    record(
      '14. same input twice → identical classification and report',
      ok,
      ok ? 'identical' : 'diverged'
    );
  }

  // -------------------------------------------------------------------------
  // Report
  // -------------------------------------------------------------------------
  console.log('');
  console.log('[E6] Results:');
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log('');
  console.log(`[E6] ${passed}/${results.length} passed`);

  if (!allPass) {
    console.log('[E6] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[E6] All E6 diagnostic tests passed');
}

main().catch((err) => {
  console.error('[E6] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
