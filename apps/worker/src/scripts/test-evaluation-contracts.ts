/**
 * Phase 3.20 — E2: controlled evaluation contract regression tests.
 *
 * Pure in-process tests of the E1 deterministic evaluator.
 * No network, no DB, no Temporal, no live LLM, no provider, no clock, no RNG.
 *
 * Run:
 *   cd apps/worker
 *   npx ts-node --transpile-only src/scripts/test-evaluation-contracts.ts
 *
 * Exits 0 when all cases pass, 1 otherwise.
 */

import {
  evaluate,
  EVALUATOR_VERSION,
  computePassed,
  DEFAULT_VERIFY_CONFIG,
} from '@agentic/ai';
import type {
  CaseDefinition,
  RunArtifact,
  EvaluationResult,
  HardContractResult,
} from '@agentic/ai';

// ---------------------------------------------------------------------------
// Result collection (matches repository convention)
// ---------------------------------------------------------------------------

const results: { name: string; pass: boolean; detail: string }[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function findContract(
  result: EvaluationResult,
  name: string
): HardContractResult | undefined {
  return result.hardContractResults.find((r) => r.name === name);
}

// ---------------------------------------------------------------------------
// Fixture helpers. Inline literals, no external fixture framework.
// `any` casts are intentional: E1's evaluator consumes only the documented
// fields (sections[].claimIds, claim ids/text/sourceIds, sourceId, verification
// entries). Building the full production shape here would duplicate it.
// ---------------------------------------------------------------------------

function makeArtifact(o: Partial<RunArtifact>): RunArtifact {
  return {
    input: {},
    terminalStatus: 'COMPLETED',
    ...o,
  } as RunArtifact;
}

function makeBrief(sectionClaimIds: string[][]): any {
  return { sections: sectionClaimIds.map((claimIds) => ({ claimIds })) };
}

function makeSource(sourceId: string): any {
  return {
    sourceId,
    source: {
      url: 'https://example.com/' + sourceId,
      finalUrl: 'https://example.com/' + sourceId,
      title: 'Source ' + sourceId,
      text: '',
      httpStatus: 200,
      contentHash: 'h-' + sourceId,
      retrievedAt: '2026-01-01T00:00:00.000Z',
    },
  };
}

function makeClaim(id: string, sourceIds: string[]): any {
  return { id, text: 'Claim ' + id, sourceIds };
}

function makeVerification(
  claimIds: string[],
  status: 'SUPPORTED' | 'UNSUPPORTED' | 'CONTRADICTED' | 'UNCERTAIN' = 'SUPPORTED'
): any {
  return claimIds.map((claimId) => ({
    claimId,
    status,
    rationale: 'reason for ' + claimId,
  }));
}

function makeVerifyBriefOutput(claimVerifications: any[]): any {
  // Reuse production computePassed; do not reimplement it here.
  const passed = computePassed(claimVerifications as any, DEFAULT_VERIFY_CONFIG);
  return { passed, claimVerifications };
}

const caseCompleted: CaseDefinition = {
  caseId: 'case-valid-completed',
  caseVersion: '1',
  category: 'controlled',
  description: 'valid completed artifact',
  expected: { terminalStatus: 'COMPLETED' },
  evaluatorRefs: ['*'],
  tags: ['valid'],
};

const caseFailed: CaseDefinition = {
  ...caseCompleted,
  caseId: 'case-valid-failed',
  description: 'valid failed artifact',
  expected: { terminalStatus: 'FAILED' },
};

// A reusable fully-valid completed artifact.
function validCompletedArtifact(): RunArtifact {
  const claims = [makeClaim('c1', ['s1'])];
  const sources = [makeSource('s1')];
  const verification = makeVerifyBriefOutput(makeVerification(['c1']));
  return makeArtifact({
    terminalStatus: 'COMPLETED',
    brief: makeBrief([['c1']]),
    claims,
    sources,
    verification,
  });
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[E2] Evaluation contract regression tests');
  console.log('[E2] evaluator version: ' + EVALUATOR_VERSION);

  // 1. Valid completed artifact — all contracts pass.
  {
    const r = evaluate(caseCompleted, validCompletedArtifact());
    const allPass = r.hardContractResults.every((x) => x.pass);
    record(
      '1. valid completed artifact',
      allPass && r.overallHardPass === true,
      `overall=${r.overallHardPass} ` +
        r.hardContractResults.map((x) => `${x.name}=${x.pass}`).join(',')
    );
  }

  // 2. Terminal status mismatch — case expects COMPLETED, artifact is FAILED.
  {
    const r = evaluate(
      caseCompleted,
      makeArtifact({ terminalStatus: 'FAILED', errorClass: 'ProviderTimeout' })
    );
    const t = findContract(r, 'terminalStateContract');
    record(
      '2. terminal status mismatch fails',
      t?.pass === false && r.overallHardPass === false,
      `terminalStateContract.pass=${t?.pass} overall=${r.overallHardPass}`
    );
  }

  // 3. COMPLETED without brief.
  {
    const claims = [makeClaim('c1', ['s1'])];
    const sources = [makeSource('s1')];
    const verification = makeVerifyBriefOutput(makeVerification(['c1']));
    const artifact = makeArtifact({
      terminalStatus: 'COMPLETED',
      claims,
      sources,
      verification,
    });
    const r = evaluate(caseCompleted, artifact);
    const t = findContract(r, 'terminalStateContract');
    record(
      '3. completed without brief fails',
      t?.pass === false && r.overallHardPass === false,
      `terminalStateContract.pass=${t?.pass} detail=${t?.detail}`
    );
  }

  // 4. COMPLETED without verification.
  {
    const claims = [makeClaim('c1', ['s1'])];
    const sources = [makeSource('s1')];
    const artifact = makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims,
      sources,
    });
    const r = evaluate(caseCompleted, artifact);
    const t = findContract(r, 'terminalStateContract');
    record(
      '4. completed without verification fails',
      t?.pass === false && r.overallHardPass === false,
      `terminalStateContract.pass=${t?.pass} detail=${t?.detail}`
    );
  }

  // 5. Brief references unknown claim.
  {
    const claims = [makeClaim('c1', ['s1'])];
    const sources = [makeSource('s1')];
    const verification = makeVerifyBriefOutput(makeVerification(['c1']));
    const artifact = makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['missing-claim']]),
      claims,
      sources,
      verification,
    });
    const r = evaluate(caseCompleted, artifact);
    const t = findContract(r, 'claimReferenceIntegrity');
    record(
      '5. brief references unknown claim fails',
      t?.pass === false,
      `claimReferenceIntegrity.pass=${t?.pass} detail=${t?.detail}`
    );
  }

  // 6. Claim references unknown source.
  {
    const claims = [makeClaim('c1', ['missing-source'])];
    const sources = [makeSource('s1')];
    const verification = makeVerifyBriefOutput(makeVerification(['c1']));
    const artifact = makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims,
      sources,
      verification,
    });
    const r = evaluate(caseCompleted, artifact);
    const t = findContract(r, 'claimSourceIntegrity');
    record(
      '6. claim references unknown source fails',
      t?.pass === false,
      `claimSourceIntegrity.pass=${t?.pass} detail=${t?.detail}`
    );
  }

  // 7. Verification references unknown claim.
  {
    const claims = [makeClaim('c1', ['s1'])];
    const sources = [makeSource('s1')];
    const artifact = makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims,
      sources,
      verification: {
        passed: true,
        claimVerifications: [
          { claimId: 'c-missing', status: 'SUPPORTED', rationale: 'x' },
        ],
      },
    });
    const r = evaluate(caseCompleted, artifact);
    const t = findContract(r, 'verificationClaimIntegrity');
    record(
      '7. verification references unknown claim fails',
      t?.pass === false,
      `verificationClaimIntegrity.pass=${t?.pass} detail=${t?.detail}`
    );
  }

  // 8. Duplicate verification claim IDs.
  {
    const claims = [makeClaim('c1', ['s1'])];
    const sources = [makeSource('s1')];
    const artifact = makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims,
      sources,
      verification: {
        passed: true,
        claimVerifications: [
          { claimId: 'c1', status: 'SUPPORTED', rationale: 'a' },
          { claimId: 'c1', status: 'SUPPORTED', rationale: 'b' },
        ],
      },
    });
    const r = evaluate(caseCompleted, artifact);
    const t = findContract(r, 'verificationClaimIntegrity');
    record(
      '8. duplicate verification claim IDs fail',
      t?.pass === false,
      `verificationClaimIntegrity.pass=${t?.pass} detail=${t?.detail}`
    );
  }

  // 9. Stored verification.passed contradicts computePassed().
  //    SUPPORTED-only, DEFAULT_VERIFY_CONFIG → recompute=true; store false.
  {
    const claims = [makeClaim('c1', ['s1'])];
    const sources = [makeSource('s1')];
    const artifact = makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims,
      sources,
      verification: {
        passed: false,
        claimVerifications: [
          { claimId: 'c1', status: 'SUPPORTED', rationale: 'grounded' },
        ],
      },
    });
    const r = evaluate(caseCompleted, artifact);
    const t = findContract(r, 'verificationConsistency');
    record(
      '9. verification passed flag inconsistent fails',
      t?.pass === false,
      `verificationConsistency.pass=${t?.pass} detail=${t?.detail}`
    );
  }

  // 10. Valid FAILED artifact — must not require brief/verification.
  {
    const artifact = makeArtifact({
      terminalStatus: 'FAILED',
      errorClass: 'ProviderTimeout',
    });
    const r = evaluate(caseFailed, artifact);
    const t = findContract(r, 'terminalStateContract');
    record(
      '10. valid FAILED artifact passes',
      t?.pass === true && r.overallHardPass === true,
      `terminalStateContract.pass=${t?.pass} overall=${r.overallHardPass}`
    );
  }

  // 11. Signals are present and do not affect hard-pass semantics.
  {
    const r = evaluate(caseCompleted, validCompletedArtifact());
    const allPass = r.hardContractResults.every((x) => x.pass);
    const hasSignals = r.signalResults.length > 0;
    const signalsWellFormed = r.signalResults.every(
      (s) => typeof s.name === 'string' && s.name.length > 0 && s.unit === 'count'
    );
    record(
      '11. signals present and do not flip overallHardPass',
      allPass && r.overallHardPass === true && hasSignals && signalsWellFormed,
      `signals=${r.signalResults.map((s) => `${s.name}=${s.value}`).join(',')} overall=${r.overallHardPass}`
    );
  }

  // 12. Determinism: same case + same artifact → equivalent results.
  {
    const artifact = validCompletedArtifact();
    const r1 = evaluate(caseCompleted, artifact);
    const r2 = evaluate(caseCompleted, artifact);
    const equal = JSON.stringify(r1) === JSON.stringify(r2);
    record(
      '12. determinism: identical inputs produce identical results',
      equal,
      equal ? 'JSON-identical' : 'results diverged'
    );
  }

  // ---------------------------------------------------------------------
  // Report
  // ---------------------------------------------------------------------
  console.log('');
  console.log('[E2] Results:');
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log('');
  console.log(`[E2] ${passed}/${results.length} passed`);

  if (!allPass) {
    console.log('[E2] SOME CONTRACT TESTS FAILED');
    process.exit(1);
  }
  console.log('[E2] All contract tests passed');
}

main().catch((err) => {
  console.error('[E2] FATAL', err);
  process.exit(1);
});
