/**
 * V2-G.5 — Offline regression tests for the deterministic evaluation comparator.
 *
 * Pure. No network, no DB, no Temporal, no LLM, no filesystem, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-evaluation-comparator.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { compareEvaluations } from '@agentic/ai';
import type {
  EvaluationResult,
  HardContractResult,
  SignalResult,
} from '@agentic/ai';
import { COMPARATOR_BASELINES } from './fixtures/evaluation-baselines';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function buildEvaluation(
  caseId: string,
  contracts: Array<{ name: string; pass: boolean; detail?: string }>,
  signals: Array<{ name: string; value: number | string | boolean | null; unit?: string }>,
  evaluatorVersion: string = '1.0.0',
  caseVersion: string = '1'
): EvaluationResult {
  const hardContractResults: HardContractResult[] = contracts.map((c) => ({
    name: c.name,
    pass: c.pass,
    detail: c.detail ?? (c.pass ? 'ok' : 'failed'),
  }));
  const signalResults: SignalResult[] = signals.map((s) => ({
    name: s.name,
    value: s.value,
    unit: s.unit ?? 'count',
  }));
  return {
    caseId,
    caseVersion,
    evaluatorVersion,
    hardContractResults,
    signalResults,
    overallHardPass: hardContractResults.every((c) => c.pass),
  };
}

async function main(): Promise<void> {
  console.log('[V2G5] Evaluation comparator tests');

  // 1. Identical baseline and current → all empty.
  {
    const baseline = COMPARATOR_BASELINES['baseline-passing'];
    const r = compareEvaluations(baseline, baseline);
    const ok =
      r.hardFailures.length === 0 &&
      r.softRegressions.length === 0 &&
      r.improvements.length === 0 &&
      r.informational.length === 0;
    record(
      '1. identical baseline and current → empty result',
      ok,
      `hardFailures=${r.hardFailures.length} softRegressions=${r.softRegressions.length} improvements=${r.improvements.length} informational=${r.informational.length}`
    );
  }

  // 2. Hard contract regression: passing → failing.
  {
    const baseline = buildEvaluation('c-1', [
      { name: 'terminalStateContract', pass: true },
    ], []);
    const current = buildEvaluation('c-1', [
      { name: 'terminalStateContract', pass: false },
    ], []);
    const r = compareEvaluations(baseline, current);
    const ok =
      r.hardFailures.length === 1 &&
      r.hardFailures[0].name === 'terminalStateContract' &&
      r.softRegressions.length === 0 &&
      r.improvements.length === 0;
    record(
      '2. hard contract regression classified as hardFailures',
      ok,
      `hardFailures=${r.hardFailures.length} first=${r.hardFailures[0]?.name}`
    );
  }

  // 3. Hard contract improvement: failing → passing.
  {
    const baseline = buildEvaluation('c-2', [
      { name: 'terminalStateContract', pass: false },
    ], []);
    const current = buildEvaluation('c-2', [
      { name: 'terminalStateContract', pass: true },
    ], []);
    const r = compareEvaluations(baseline, current);
    const ok =
      r.improvements.length === 1 &&
      r.improvements[0].name === 'terminalStateContract' &&
      r.hardFailures.length === 0 &&
      r.softRegressions.length === 0;
    record(
      '3. hard contract improvement classified as improvements',
      ok,
      `improvements=${r.improvements.length}`
    );
  }

  // 4. Soft regression: higher-is-better, big drop.
  {
    const baseline = buildEvaluation('c-3', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const current = buildEvaluation('c-3', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 50 }]);
    const r = compareEvaluations(baseline, current, {
      signalDirection: 'higher-is-better',
      signalTolerance: 0.1,
    });
    const ok =
      r.softRegressions.length === 1 &&
      r.softRegressions[0].name === 'claimCount' &&
      r.hardFailures.length === 0 &&
      r.improvements.length === 0;
    record(
      '4. soft regression detected with direction higher-is-better',
      ok,
      `softRegressions=${r.softRegressions.length}`
    );
  }

  // 5. Improvement: higher-is-better, big rise.
  {
    const baseline = buildEvaluation('c-4', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 50 }]);
    const current = buildEvaluation('c-4', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const r = compareEvaluations(baseline, current, {
      signalDirection: 'higher-is-better',
      signalTolerance: 0.1,
    });
    const ok = r.improvements.length === 1 && r.softRegressions.length === 0;
    record(
      '5. improvement detected with direction higher-is-better',
      ok,
      `improvements=${r.improvements.length}`
    );
  }

  // 6. Change within tolerance → not reported.
  {
    const baseline = buildEvaluation('c-5', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const current = buildEvaluation('c-5', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 105 }]);
    const r = compareEvaluations(baseline, current, {
      signalDirection: 'higher-is-better',
      signalTolerance: 0.1,
    });
    const ok =
      r.softRegressions.length === 0 &&
      r.improvements.length === 0 &&
      r.informational.length === 0 &&
      r.hardFailures.length === 0;
    record(
      '6. change within tolerance is not reported',
      ok,
      `hardFailures=${r.hardFailures.length} softRegressions=${r.softRegressions.length} improvements=${r.improvements.length} informational=${r.informational.length}`
    );
  }

  // 7. Neutral direction: any change beyond tolerance → informational.
  {
    const baseline = buildEvaluation('c-6', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const current = buildEvaluation('c-6', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 50 }]);
    const r = compareEvaluations(baseline, current, {
      signalDirection: 'neutral',
      signalTolerance: 0.1,
    });
    const ok =
      r.informational.length === 1 &&
      r.informational[0].name === 'claimCount' &&
      r.softRegressions.length === 0 &&
      r.improvements.length === 0;
    record(
      '7. neutral direction change is informational',
      ok,
      `informational=${r.informational.length}`
    );
  }

  // 8. Baseline contract missing from current → hardFailures.
  {
    const baseline = buildEvaluation('c-7', [
      { name: 'terminalStateContract', pass: true },
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const current = buildEvaluation('c-7', [
      { name: 'terminalStateContract', pass: true },
    ], []);
    const r = compareEvaluations(baseline, current);
    const ok =
      r.hardFailures.length === 1 &&
      r.hardFailures[0].name === 'schemaShapeValid' &&
      r.informational.length === 0;
    record(
      '8. baseline contract missing from current is a hardFailure',
      ok,
      `hardFailures=${r.hardFailures.length} informational=${r.informational.length}`
    );
  }

  // 9. Missing signal in current → informational.
  {
    const baseline = buildEvaluation('c-8', [
      { name: 'schemaShapeValid', pass: true },
    ], [
      { name: 'claimCount', value: 10 },
      { name: 'sourceCount', value: 5 },
    ]);
    const current = buildEvaluation('c-8', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 10 }]);
    const r = compareEvaluations(baseline, current);
    const ok =
      r.informational.length === 1 &&
      r.informational[0].name === 'sourceCount';
    record(
      '9. signal missing in current is informational',
      ok,
      `informational=${r.informational.length}`
    );
  }

  // 10. Determinism: same inputs → JSON-identical output.
  {
    const baseline = buildEvaluation('c-9', [
      { name: 'terminalStateContract', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const current = buildEvaluation('c-9', [
      { name: 'terminalStateContract', pass: false },
    ], [{ name: 'claimCount', value: 50 }]);
    const cfg = {
      signalDirection: 'higher-is-better' as const,
      signalTolerance: 0.1,
    };
    const a = JSON.stringify(compareEvaluations(baseline, current, cfg));
    const b = JSON.stringify(compareEvaluations(baseline, current, cfg));
    record(
      '10. determinism: identical inputs → JSON-identical output',
      a === b,
      a === b ? 'JSON-identical' : 'diverged'
    );
  }

  // 11. Comparator does not mutate inputs.
  {
    const baseline = buildEvaluation('c-10', [
      { name: 'terminalStateContract', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const current = buildEvaluation('c-10', [
      { name: 'terminalStateContract', pass: false },
    ], [{ name: 'claimCount', value: 50 }]);
    const bSnapshot = JSON.stringify(baseline);
    const cSnapshot = JSON.stringify(current);
    compareEvaluations(baseline, current, {
      signalDirection: 'higher-is-better',
    });
    const ok =
      JSON.stringify(baseline) === bSnapshot &&
      JSON.stringify(current) === cSnapshot;
    record(
      '11. comparator does not mutate inputs',
      ok,
      ok ? 'unchanged' : 'mutated'
    );
  }

  // 12. Evaluator version mismatch → informational.
  {
    const baseline = buildEvaluation('c-11', [
      { name: 'schemaShapeValid', pass: true },
    ], [], '1.0.0');
    const current = buildEvaluation('c-11', [
      { name: 'schemaShapeValid', pass: true },
    ], [], '2.0.0');
    const r = compareEvaluations(baseline, current);
    const ok = r.informational.some((d) => d.name === 'evaluatorVersion');
    record(
      '12. evaluator version mismatch is informational',
      ok,
      `informational=${r.informational.length}`
    );
  }

  // 13. Case version mismatch → informational.
  {
    const baseline = buildEvaluation('c-12', [
      { name: 'schemaShapeValid', pass: true },
    ], [], '1.0.0', '1');
    const current = buildEvaluation('c-12', [
      { name: 'schemaShapeValid', pass: true },
    ], [], '1.0.0', '2');
    const r = compareEvaluations(baseline, current);
    const ok = r.informational.some((d) => d.name === 'caseVersion');
    record(
      '13. case version mismatch is informational',
      ok,
      `informational=${r.informational.length}`
    );
  }

  // 14. Empty signals in both → no crash.
  {
    const baseline = buildEvaluation('c-13', [
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const current = buildEvaluation('c-13', [
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const r = compareEvaluations(baseline, current);
    const ok =
      r.hardFailures.length === 0 &&
      r.softRegressions.length === 0 &&
      r.improvements.length === 0 &&
      r.informational.length === 0;
    record('14. empty signals → no crash, empty result', ok, 'ok');
  }

  // 15. Per-case tolerance override.
  {
    const baseline = buildEvaluation('c-14', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const current = buildEvaluation('c-14', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 80 }]);
    const r = compareEvaluations(baseline, current, {
      signalDirection: 'higher-is-better',
      signalTolerance: 0.05,
      perCase: { 'c-14': { signalTolerance: 0.5 } },
    });
    const ok =
      r.softRegressions.length === 0 && r.improvements.length === 0;
    record(
      '15. per-case tolerance override suppresses the report',
      ok,
      `softRegressions=${r.softRegressions.length} improvements=${r.improvements.length}`
    );
  }

  // 16. Per-case direction override.
  {
    const baseline = buildEvaluation('c-15', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 100 }]);
    const current = buildEvaluation('c-15', [
      { name: 'schemaShapeValid', pass: true },
    ], [{ name: 'claimCount', value: 200 }]);
    const r = compareEvaluations(baseline, current, {
      signalDirection: 'neutral',
      perCase: { 'c-15': { signalDirection: 'lower-is-better' } },
    });
    const ok =
      r.softRegressions.length === 1 && r.improvements.length === 0;
    record(
      '16. per-case direction override works',
      ok,
      `softRegressions=${r.softRegressions.length} improvements=${r.improvements.length}`
    );
  }

  // 17. Current-only contract → informational.
  {
    const baseline = buildEvaluation('c-16', [
      { name: 'terminalStateContract', pass: true },
    ], []);
    const current = buildEvaluation('c-16', [
      { name: 'terminalStateContract', pass: true },
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const r = compareEvaluations(baseline, current);
    const ok =
      r.hardFailures.length === 0 &&
      r.improvements.length === 0 &&
      r.informational.some((d) => d.name === 'schemaShapeValid');
    record(
      '17. current-only contract is informational',
      ok,
      `informational=${r.informational.length} hardFailures=${r.hardFailures.length}`
    );
  }

  // 18. caseId mismatch → explicit non-comparable signal.
  {
    const baseline = buildEvaluation('c-17a', [
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const current = buildEvaluation('c-17b', [
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const r = compareEvaluations(baseline, current);
    const ok = r.informational.some((d) => d.name === 'contextMismatch:caseId');
    record(
      '18. caseId mismatch produces contextMismatch:caseId',
      ok,
      `informational=${r.informational.length}`
    );
  }

  // 19. caseId mismatch handling is deterministic.
  {
    const baseline = buildEvaluation('c-18a', [
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const current = buildEvaluation('c-18b', [
      { name: 'schemaShapeValid', pass: true },
    ], []);
    const a = JSON.stringify(compareEvaluations(baseline, current));
    const b = JSON.stringify(compareEvaluations(baseline, current));
    record(
      '19. caseId mismatch handling is deterministic',
      a === b,
      a === b ? 'JSON-identical' : 'diverged'
    );
  }

  console.log('');
  console.log('[V2G5] Results:');
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log('');
  console.log(`[V2G5] ${passed}/${results.length} passed`);

  if (!allPass) {
    console.log('[V2G5] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[V2G5] All comparator tests passed');
}

main().catch((err) => {
  console.error('[V2G5] FATAL', err);
  process.exit(1);
});
