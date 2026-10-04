/**
 * E3 — Controlled fixture cases.
 *
 * Static, deterministic fixtures for the E3 fixture runner.
 * No network, no DB, no Temporal, no live LLM, no filesystem I/O.
 *
 * Each fixture pairs a CaseDefinition with a RunArtifact and declares the
 * expected overallHardPass outcome. The runner evaluates every fixture
 * with the frozen E1 evaluator and asserts the expectation.
 *
 * Contract types (CaseDefinition, RunArtifact) are imported from the
 * frozen @agentic/ai surface. This module does not redefine them.
 */

import type { CaseDefinition, RunArtifact } from '@agentic/ai';

export interface EvaluationFixtureCase {
  name: string;
  caseDef: CaseDefinition;
  artifact: RunArtifact;
  expectPass: boolean;
}

// ---------------------------------------------------------------------------
// Helpers — inline builders, matching the existing evaluation test convention.
// ---------------------------------------------------------------------------

function makeSource(sourceId: string, text: string = 'source text'): any {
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

function makeBrief(sectionClaimIds: string[][]): any {
  return { sections: sectionClaimIds.map((claimIds) => ({ claimIds })) };
}

function makeVerification(
  claimIds: string[],
  status: 'SUPPORTED' | 'UNSUPPORTED' | 'CONTRADICTED' | 'UNCERTAIN' = 'SUPPORTED'
): any {
  return claimIds.map((claimId) => ({
    claimId,
    status,
    rationale: `rationale for ${claimId}`,
  }));
}

function makeArtifact(o: Partial<RunArtifact>): RunArtifact {
  return {
    input: {},
    terminalStatus: 'COMPLETED',
    ...o,
  } as RunArtifact;
}

function caseFor(
  caseId: string,
  description: string,
  expectedTerminalStatus: 'COMPLETED' | 'FAILED' | 'CANCELLED'
): CaseDefinition {
  return {
    caseId,
    caseVersion: '1',
    category: 'controlled',
    description,
    expected: { terminalStatus: expectedTerminalStatus },
    evaluatorRefs: ['*'],
    tags: ['e3'],
  };
}

// ---------------------------------------------------------------------------
// Fixtures — one per contract behaviour. 10 cases.
// ---------------------------------------------------------------------------

export const EVALUATION_FIXTURES: EvaluationFixtureCase[] = [
  {
    name: '1. valid COMPLETED artifact with full evidence',
    caseDef: caseFor('e3-valid-completed', 'valid completed', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims: [makeClaim('c1', 'Example claim text.', ['s1'])],
      sources: [makeSource('s1')],
      verification: {
        passed: true,
        claimVerifications: makeVerification(['c1']),
      },
    }),
    expectPass: true,
  },
  {
    name: '2. valid FAILED artifact with errorClass',
    caseDef: caseFor('e3-valid-failed', 'valid failed', 'FAILED'),
    artifact: makeArtifact({
      terminalStatus: 'FAILED',
      errorClass: 'ProviderTimeout',
    }),
    expectPass: true,
  },
  {
    name: '3. terminal status mismatch (COMPLETED expected, FAILED delivered)',
    caseDef: caseFor('e3-status-mismatch', 'status mismatch', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'FAILED',
      errorClass: 'ProviderTimeout',
    }),
    expectPass: false,
  },
  {
    name: '4. COMPLETED without brief',
    caseDef: caseFor('e3-no-brief', 'missing brief', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      claims: [makeClaim('c1', 'Example claim text.', ['s1'])],
      sources: [makeSource('s1')],
      verification: {
        passed: true,
        claimVerifications: makeVerification(['c1']),
      },
    }),
    expectPass: false,
  },
  {
    name: '5. COMPLETED without verification',
    caseDef: caseFor('e3-no-verification', 'missing verification', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims: [makeClaim('c1', 'Example claim text.', ['s1'])],
      sources: [makeSource('s1')],
    }),
    expectPass: false,
  },
  {
    name: '6. brief references unknown claim',
    caseDef: caseFor('e3-brief-unknown-claim', 'unknown claim ref', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c-missing']]),
      claims: [makeClaim('c1', 'Example claim text.', ['s1'])],
      sources: [makeSource('s1')],
      verification: {
        passed: true,
        claimVerifications: makeVerification(['c1']),
      },
    }),
    expectPass: false,
  },
  {
    name: '7. claim references unknown source',
    caseDef: caseFor('e3-claim-unknown-source', 'unknown source ref', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims: [makeClaim('c1', 'Example claim text.', ['s-missing'])],
      sources: [makeSource('s1')],
      verification: {
        passed: true,
        claimVerifications: makeVerification(['c1']),
      },
    }),
    expectPass: false,
  },
  {
    name: '8. verification references unknown claim',
    caseDef: caseFor('e3-verification-unknown-claim', 'unknown verification ref', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims: [makeClaim('c1', 'Example claim text.', ['s1'])],
      sources: [makeSource('s1')],
      verification: {
        passed: true,
        claimVerifications: makeVerification(['c-missing']),
      },
    }),
    expectPass: false,
  },
  {
    name: '9. duplicate verification claim IDs',
    caseDef: caseFor('e3-duplicate-verification', 'duplicate verification', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims: [makeClaim('c1', 'Example claim text.', ['s1'])],
      sources: [makeSource('s1')],
      verification: {
        passed: true,
        claimVerifications: [
          { claimId: 'c1', status: 'SUPPORTED', rationale: 'a' },
          { claimId: 'c1', status: 'SUPPORTED', rationale: 'b' },
        ],
      },
    }),
    expectPass: false,
  },
  {
    name: '10. verification.passed inconsistent with recomputation',
    caseDef: caseFor('e3-passed-inconsistent', 'stored passed contradicts recomputation', 'COMPLETED'),
    artifact: makeArtifact({
      terminalStatus: 'COMPLETED',
      brief: makeBrief([['c1']]),
      claims: [makeClaim('c1', 'Example claim text.', ['s1'])],
      sources: [makeSource('s1')],
      verification: {
        passed: false,
        claimVerifications: makeVerification(['c1']),
      },
    }),
    expectPass: false,
  },
];
