/**
 * E5 — deterministic offline tests for the LLM-as-judge evaluation layer.
 *
 * Uses an injected mock LLMProvider. No network. No real LLM. No Temporal.
 * No database. No file writes.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-evaluation-judge.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { judge, JUDGE_VERSION, LLMProviderError } from '@agentic/ai';
import type {
  CaseDefinition,
  RunArtifact,
  JudgeResult,
  JudgeDimension,
  LLMProvider,
} from '@agentic/ai';

// ---------------------------------------------------------------------------
// Result collection (repository convention)
// ---------------------------------------------------------------------------

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

// ---------------------------------------------------------------------------
// Mock LLM provider
// ---------------------------------------------------------------------------

type MockResponse = { parsed: unknown } | Error;

function makeMockProvider(responses: MockResponse[]): LLMProvider {
  let i = 0;
  return {
    async generate(): Promise<any> {
      const r = responses[i++ % responses.length];
      if (r instanceof Error) throw r;
      return { parsed: r.parsed };
    },
  } as unknown as LLMProvider;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DUMMY_CTX = { organizationId: 'org-1', taskId: 'task-1' };

const CASE_COMPLETED: CaseDefinition = {
  caseId: 'e5-case-completed',
  caseVersion: '1',
  category: 'controlled',
  description: 'research brief about Stripe',
  expected: { terminalStatus: 'COMPLETED' },
  evaluatorRefs: ['*'],
  tags: ['e5'],
};

const CASE_FAILED: CaseDefinition = {
  caseId: 'e5-case-failed',
  caseVersion: '1',
  category: 'controlled',
  description: 'research brief that failed',
  expected: { terminalStatus: 'FAILED' },
  evaluatorRefs: ['*'],
  tags: ['e5'],
};

function makeSource(sourceId: string, text: string): any {
  return {
    sourceId,
    source: {
      url: `https://example.com/${sourceId}`,
      finalUrl: `https://example.com/${sourceId}`,
      title: `Source ${sourceId}`,
      text,
      httpStatus: 200,
      contentHash: `h-${sourceId}`,
      retrievedAt: '2026-01-01T00:00:00.000Z',
    },
  };
}

function makeClaim(id: string, text: string, sourceIds: string[]): any {
  return { id, text, sourceIds };
}

const highQualityArtifact: RunArtifact = {
  input: {},
  terminalStatus: 'COMPLETED',
  brief: { sections: [{ claimIds: ['c1'] }] } as any,
  claims: [makeClaim('c1', 'Stripe provides payment infrastructure.', ['s1'])],
  sources: [makeSource('s1', 'Stripe provides payment infrastructure to businesses.')],
  verification: {
    passed: true,
    claimVerifications: [
      { claimId: 'c1', status: 'SUPPORTED', rationale: 'source says so' },
    ],
  } as any,
};

const lowQualityArtifact: RunArtifact = {
  ...highQualityArtifact,
  // Same shape, but the mock below will reflect low quality in the judge output.
};

const unsupportedClaimArtifact: RunArtifact = {
  input: {},
  terminalStatus: 'COMPLETED',
  brief: { sections: [{ claimIds: ['c1'] }] } as any,
  claims: [makeClaim('c1', 'Stripe is the largest bank in the world.', ['s1'])],
  sources: [makeSource('s1', 'The weather in Bengaluru is warm today.')],
  verification: {
    passed: false,
    claimVerifications: [
      { claimId: 'c1', status: 'UNSUPPORTED', rationale: 'irrelevant source' },
    ],
  } as any,
};

// ---------------------------------------------------------------------------
// Canned judge outputs
// ---------------------------------------------------------------------------

function dim(
  name: JudgeDimension['name'],
  score: 1 | 2 | 3 | 4 | 5,
  grounding: JudgeDimension['grounding'],
  reason: string,
  evidenceRefs: string[]
): JudgeDimension {
  return { name, score, grounding, reason, evidenceRefs };
}

function allFive(
  score: 1 | 2 | 3 | 4 | 5,
  grounding: JudgeDimension['grounding'],
  refs: string[]
): JudgeDimension[] {
  return [
    dim('claimSupportQuality', score, grounding, 'judged', refs),
    dim('sourceQuality', score, grounding, 'judged', refs),
    dim('synthesisQuality', score, grounding, 'judged', refs),
    dim('completeness', score, grounding, 'judged', refs),
    dim('citationIntegrity', score, grounding, 'judged', refs),
  ];
}

const HIGH_QUALITY_OUTPUT = { dimensions: allFive(5, 'supported', ['c1', 's1']) };
const LOW_QUALITY_OUTPUT = { dimensions: allFive(2, 'partially_supported', ['c1', 's1']) };
const UNSUPPORTED_OUTPUT = {
  dimensions: [
    dim('claimSupportQuality', 1, 'unsupported', 'no support', []),
    dim('sourceQuality', 2, 'partially_supported', 'poor', ['s1']),
    dim('synthesisQuality', 2, 'partially_supported', 'partial', ['c1']),
    dim('completeness', 3, 'partially_supported', 'partial', ['c1']),
    dim('citationIntegrity', 2, 'partially_supported', 'partial', ['c1', 's1']),
  ],
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[E5] LLM-as-judge offline tests');
  console.log('[E5] judge version: ' + JUDGE_VERSION);

  // 1. High-quality artifact + valid stub
  {
    const provider = makeMockProvider([{ parsed: HIGH_QUALITY_OUTPUT }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider, {
      judgeProvider: 'mock',
      judgeModel: 'mock-1',
    });
    const ok =
      r.status === 'completed' &&
      r.dimensions.length === 5 &&
      r.dimensions.every((d) => d.score >= 4);
    record(
      '1. high-quality artifact completes',
      ok,
      `status=${r.status} dims=${r.dimensions.length}`
    );
  }

  // 2. Low-quality artifact + valid stub
  {
    const provider = makeMockProvider([{ parsed: LOW_QUALITY_OUTPUT }]);
    const r = await judge(CASE_COMPLETED, lowQualityArtifact, provider);
    const ok =
      r.status === 'completed' && r.dimensions.some((d) => d.score <= 2);
    record(
      '2. low-quality artifact reflects low scores',
      ok,
      `status=${r.status} min=${Math.min(...r.dimensions.map((d) => d.score))}`
    );
  }

  // 3. Unsupported claim grounding accepted with empty evidenceRefs
  {
    const provider = makeMockProvider([{ parsed: UNSUPPORTED_OUTPUT }]);
    const r = await judge(CASE_COMPLETED, unsupportedClaimArtifact, provider);
    const dim0 = r.dimensions.find((d) => d.name === 'claimSupportQuality');
    const ok =
      r.status === 'completed' &&
      !!dim0 &&
      dim0.grounding === 'unsupported' &&
      dim0.evidenceRefs.length === 0;
    record(
      '3. unsupported claim grounding is accepted',
      ok,
      `status=${r.status} grounding=${dim0?.grounding} refs=${dim0?.evidenceRefs.length}`
    );
  }

  // 4. Contradictory evidence: judge marks weak + unsupported
  {
    const contradictory = {
      dimensions: [
        dim('claimSupportQuality', 2, 'unsupported', 'contradicted', []),
        dim('sourceQuality', 3, 'partially_supported', 'sources exist', ['s1']),
        dim('synthesisQuality', 3, 'partially_supported', 'reflects claims', ['c1']),
        dim('completeness', 3, 'partially_supported', 'ok', ['c1']),
        dim('citationIntegrity', 3, 'partially_supported', 'ok', ['c1', 's1']),
      ],
    };
    const provider = makeMockProvider([{ parsed: contradictory }]);
    const r = await judge(CASE_COMPLETED, unsupportedClaimArtifact, provider);
    const dim0 = r.dimensions.find((d) => d.name === 'claimSupportQuality');
    const ok =
      r.status === 'completed' && dim0?.score === 2 && dim0?.grounding === 'unsupported';
    record(
      '4. contradictory evidence reflected',
      ok,
      `score=${dim0?.score} grounding=${dim0?.grounding}`
    );
  }

  // 5. Incomplete support reflected in completeness
  {
    const incomplete = {
      dimensions: [
        dim('claimSupportQuality', 3, 'partially_supported', 'partial', ['c1']),
        dim('sourceQuality', 3, 'partially_supported', 'partial', ['s1']),
        dim('synthesisQuality', 3, 'partially_supported', 'partial', ['c1']),
        dim('completeness', 2, 'unsupported', 'missing sections', []),
        dim('citationIntegrity', 3, 'partially_supported', 'ok', ['c1', 's1']),
      ],
    };
    const provider = makeMockProvider([{ parsed: incomplete }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const complete = r.dimensions.find((d) => d.name === 'completeness');
    const ok = r.status === 'completed' && complete?.score === 2;
    record(
      '5. incomplete support reflected in completeness',
      ok,
      `complete=${complete?.score}`
    );
  }

  // 6. Valid structured judge result: shape enforcement
  {
    const provider = makeMockProvider([{ parsed: HIGH_QUALITY_OUTPUT }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const names = new Set(r.dimensions.map((d) => d.name));
    const expectedNames = [
      'claimSupportQuality',
      'sourceQuality',
      'synthesisQuality',
      'completeness',
      'citationIntegrity',
    ];
    const ok =
      r.status === 'completed' &&
      r.dimensions.length === 5 &&
      expectedNames.every((n) => names.has(n as any));
    record(
      '6. exactly five canonical dimension names present',
      ok,
      `count=${r.dimensions.length}`
    );
  }

  // 7. Malformed JSON
  {
    const badProvider: LLMProvider = {
      async generate(): Promise<any> {
        throw new Error('parse error simulated');
      },
    } as unknown as LLMProvider;
    const r = await judge(CASE_COMPLETED, highQualityArtifact, badProvider);
    const ok = r.status !== 'completed';
    record(
      '7. provider throw → not completed',
      ok,
      `status=${r.status}`
    );
  }

  // 8. Invalid score (out of range)
  {
    const invalidScore = {
      dimensions: [
        dim('claimSupportQuality', 9 as any, 'supported', 'bad', ['c1']),
        dim('sourceQuality', 5, 'supported', 'ok', ['s1']),
        dim('synthesisQuality', 5, 'supported', 'ok', ['c1']),
        dim('completeness', 5, 'supported', 'ok', ['c1']),
        dim('citationIntegrity', 5, 'supported', 'ok', ['c1', 's1']),
      ],
    };
    const provider = makeMockProvider([{ parsed: invalidScore }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const ok = r.status === 'failed';
    record(
      '8. invalid score rejected',
      ok,
      `status=${r.status} detail=${r.errorDetail?.slice(0, 60)}`
    );
  }

  // 9. Missing required field
  {
    const missing = {
      dimensions: [
        { name: 'claimSupportQuality', grounding: 'supported', evidenceRefs: ['c1'] },
      ],
    };
    const provider = makeMockProvider([{ parsed: missing }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const ok = r.status === 'failed';
    record(
      '9. missing required field rejected',
      ok,
      `status=${r.status}`
    );
  }

  // 10. Timeout → unavailable
  {
    const timeoutErr = new Error('timeout');
    timeoutErr.name = 'AbortError';
    const provider = makeMockProvider([timeoutErr]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const ok = r.status === 'unavailable' && r.errorDetail === 'timeout';
    record(
      '10. timeout → unavailable',
      ok,
      `status=${r.status} detail=${r.errorDetail}`
    );
  }

  // 11. Provider failure → unavailable
  {
    const providerErr = new Error('connection refused');
    const provider = makeMockProvider([providerErr]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const ok = r.status === 'unavailable' && (r.errorDetail?.startsWith('provider error') ?? false);
    record(
      '11. provider failure → unavailable',
      ok,
      `status=${r.status} detail=${(r.errorDetail ?? '').slice(0, 40)}`
    );
  }

  // 12. Deterministic repeated evaluation
  {
    const provider = makeMockProvider([{ parsed: HIGH_QUALITY_OUTPUT }]);
    const r1 = await judge(CASE_COMPLETED, highQualityArtifact, provider, {
      judgeProvider: 'mock',
      judgeModel: 'mock-1',
    });
    const provider2 = makeMockProvider([{ parsed: HIGH_QUALITY_OUTPUT }]);
    const r2 = await judge(CASE_COMPLETED, highQualityArtifact, provider2, {
      judgeProvider: 'mock',
      judgeModel: 'mock-1',
    });
    const strip = (r: JudgeResult) => {
      const { judgeTimestamp, ...rest } = r;
      return JSON.stringify(rest);
    };
    const ok = strip(r1) === strip(r2);
    record(
      '12. determinism (identical inputs → identical result modulo timestamp)',
      ok,
      ok ? 'JSON-identical' : 'results diverged'
    );
  }

  // 13. Unknown evidence ref → failed
  {
    const badRef = {
      dimensions: [
        dim('claimSupportQuality', 5, 'supported', 'ok', ['does-not-exist']),
        dim('sourceQuality', 5, 'supported', 'ok', ['s1']),
        dim('synthesisQuality', 5, 'supported', 'ok', ['c1']),
        dim('completeness', 5, 'supported', 'ok', ['c1']),
        dim('citationIntegrity', 5, 'supported', 'ok', ['c1', 's1']),
      ],
    };
    const provider = makeMockProvider([{ parsed: badRef }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const ok = r.status === 'failed' && !!r.errorDetail?.includes('unknown evidence ref');
    record(
      '13. unknown evidence ref rejected',
      ok,
      `status=${r.status}`
    );
  }

  // 14. Empty evidenceRefs on non-unsupported grounding → failed
  {
    const emptyRefs = {
      dimensions: [
        dim('claimSupportQuality', 5, 'supported', 'ok', []),
        dim('sourceQuality', 5, 'supported', 'ok', ['s1']),
        dim('synthesisQuality', 5, 'supported', 'ok', ['c1']),
        dim('completeness', 5, 'supported', 'ok', ['c1']),
        dim('citationIntegrity', 5, 'supported', 'ok', ['c1', 's1']),
      ],
    };
    const provider = makeMockProvider([{ parsed: emptyRefs }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const ok = r.status === 'failed' && !!r.errorDetail?.includes('no evidenceRefs');
    record(
      '14. empty evidenceRefs on supported grounding rejected',
      ok,
      `status=${r.status}`
    );
  }

  // 15. Hard-contract evaluation is not touched by E5 (import isolation)
  {
    // This is a structural test: judge() cannot modify hard-contract results
    // because it does not receive the EvaluationResult.
    const provider = makeMockProvider([{ parsed: HIGH_QUALITY_OUTPUT }]);
    const r = await judge(CASE_COMPLETED, highQualityArtifact, provider);
    const ok =
      !('overallHardPass' in r) &&
      !('hardContractResults' in r) &&
      !('signalResults' in r);
    record(
      '15. judge result contains no hard-contract fields',
      ok,
      `keys=${Object.keys(r).sort().join(',')}`
    );
  }

  // -------------------------------------------------------------------------
  // Report
  // -------------------------------------------------------------------------
  console.log('');
  console.log('[E5] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log(`[E5] ${passed}/${results.length} passed`);

  if (!all) {
    console.log('[E5] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[E5] All tests passed');
}

main().catch((err) => {
  console.error('[E5] FATAL', err);
  process.exit(1);
});
