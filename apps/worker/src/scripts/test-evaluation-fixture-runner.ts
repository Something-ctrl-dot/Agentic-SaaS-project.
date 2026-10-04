/**
 * E3 — Controlled fixture runner.
 *
 * Iterates a static fixture set, evaluates each (CaseDefinition, RunArtifact)
 * pair with the frozen E1 evaluator, and asserts each fixture's expected
 * overallHardPass outcome.
 *
 * Pure, deterministic, offline. No network, no DB, no Temporal, no LLM,
 * no filesystem I/O, no clock reads, no randomness.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-evaluation-fixture-runner.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { evaluate, EVALUATOR_VERSION } from '@agentic/ai';
import { EVALUATION_FIXTURES } from './fixtures/evaluation-cases';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function main(): void {
  console.log('[E3] Controlled fixture runner');
  console.log('[E3] evaluator version: ' + EVALUATOR_VERSION);
  console.log('[E3] fixtures loaded: ' + EVALUATION_FIXTURES.length);
  console.log('');

  // Determinism check: run the whole fixture set twice, compare serialized
  // per-case outputs. Same inputs -> same outputs. No clock, no RNG.
  const firstRun = EVALUATION_FIXTURES.map((f) => evaluate(f.caseDef, f.artifact));
  const secondRun = EVALUATION_FIXTURES.map((f) => evaluate(f.caseDef, f.artifact));
  const determinism =
    JSON.stringify(firstRun) === JSON.stringify(secondRun);

  record(
    '0. determinism: full fixture set evaluated twice is JSON-identical',
    determinism,
    determinism ? 'JSON-identical' : 'diverged'
  );

  // Per-fixture expectation check.
  EVALUATION_FIXTURES.forEach((fixture, idx) => {
    const r = evaluate(fixture.caseDef, fixture.artifact);
    const matched = r.overallHardPass === fixture.expectPass;
    const failedContracts = r.hardContractResults
      .filter((c) => !c.pass)
      .map((c) => c.name)
      .join(',');
    record(
      `${idx + 1}. ${fixture.name}`,
      matched,
      `expected=${fixture.expectPass} actual=${r.overallHardPass} ` +
        `contracts=${r.hardContractResults.length} ` +
        `signals=${r.signalResults.length}` +
        (failedContracts ? ` failed=[${failedContracts}]` : '')
    );
  });

  console.log('[E3] Results:');
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log('');
  console.log(`[E3] ${passed}/${results.length} passed`);

  if (!allPass) {
    console.log('[E3] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[E3] All fixture runner tests passed');
}

main();
