/**
 * E5 — Live LLM-as-judge caller.
 *
 * Caller-invoked only. Not wired into any production path.
 *
 * Invokes the frozen E5 judge() against a real LLMProvider using a small
 * local synthetic fixture. The purpose is to validate that the E5 judge
 * integrates cleanly with the existing LLM provider architecture.
 *
 * PREREQUISITES:
 *   - LLM_PROVIDER + provider credentials set in the shell environment.
 *     This repository does not auto-load .env; source it manually:
 *       cd /Users/rashida/agentic-saas
 *       set -a && . ./.env && set +a
 *
 * RUN (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-evaluation-judge-live.ts
 *
 * EXIT CODES:
 *   0 — judge returned status: 'completed'
 *   1 — judge returned 'failed' | 'unavailable', or any unexpected error
 *
 * SECURITY:
 *   - Never prints the API key, the authorization header, the prompt,
 *     or any environment variable value.
 *   - On error, prints only err.message.
 *
 * The fixture here is a synthetic local evaluation input (mode: 'fixture').
 * It is NOT an E3 artifact, NOT a live research result, and NOT an E4
 * baseline. It must never be reclassified as any of those.
 */

import { judge, JUDGE_VERSION } from '@agentic/ai';
import type {
  CaseDefinition,
  RunArtifact,
  JudgeResult,
} from '@agentic/ai';
import { selectLLMProvider, type ProviderEnv } from '../ai/client';

// ---------------------------------------------------------------------------
// Synthetic fixture (local, deterministic, not persisted, not production)
// ---------------------------------------------------------------------------

const FIXTURE_CASE_ID = 'e5-live-fixture-v1';
const FIXTURE_CASE_VERSION = '1';

const CASE: CaseDefinition = {
  caseId: FIXTURE_CASE_ID,
  caseVersion: FIXTURE_CASE_VERSION,
  category: 'controlled',
  description:
    'Synthetic local fixture: evaluate a brief about Example Widgets Corp against its supplied sources.',
  expected: { terminalStatus: 'COMPLETED' },
  evaluatorRefs: ['*'],
  tags: ['e5', 'live-caller-fixture', 'synthetic'],
};

const ARTIFACT: RunArtifact = {
  input: { companyName: 'Example Widgets Corp' },
  terminalStatus: 'COMPLETED',
  mode: 'fixture',
  caseId: FIXTURE_CASE_ID,
  caseVersion: FIXTURE_CASE_VERSION,

  brief: {
    sections: [
      { claimIds: ['c1', 'c2'] },
      { claimIds: ['c3', 'c4'] },
    ],
  } as unknown as RunArtifact['brief'],

  claims: [
    {
      id: 'c1',
      text: 'Example Widgets Corp was founded in 2015 in Bengaluru.',
      sourceIds: ['s1'],
    },
    {
      id: 'c2',
      text: 'Example Widgets Corp offers a cloud-based widget management platform.',
      sourceIds: ['s1', 's2'],
    },
    {
      id: 'c3',
      text: 'Example Widgets Corp raised a $12M Series A round in 2023.',
      sourceIds: ['s3'],
    },
    {
      id: 'c4',
      text: 'Example Widgets Corp employs approximately 80 people.',
      sourceIds: ['s2'],
    },
  ] as unknown as RunArtifact['claims'],

  sources: [
    {
      sourceId: 's1',
      source: {
        url: 'https://fixture.example.com/about',
        finalUrl: 'https://fixture.example.com/about',
        title: 'About Example Widgets Corp',
        text:
          'Example Widgets Corp was founded in 2015 in Bengaluru, India. ' +
          'The company offers a cloud-based widget management platform that ' +
          'helps small and mid-sized businesses inventory and track widgets.',
        httpStatus: 200,
        contentHash: 'fixture-hash-s1',
        retrievedAt: '2026-01-01T00:00:00.000Z',
      },
    },
    {
      sourceId: 's2',
      source: {
        url: 'https://fixture.example.com/company-profile',
        finalUrl: 'https://fixture.example.com/company-profile',
        title: 'Example Widgets Corp Company Profile',
        text:
          'Example Widgets Corp provides a cloud-based widget management ' +
          'platform. As of its latest public update, the company employs ' +
          'approximately 80 people.',
        httpStatus: 200,
        contentHash: 'fixture-hash-s2',
        retrievedAt: '2026-01-01T00:00:00.000Z',
      },
    },
    {
      sourceId: 's3',
      source: {
        url: 'https://fixture.example.com/funding-news',
        finalUrl: 'https://fixture.example.com/funding-news',
        title: 'Example Widgets Corp Raises Series A',
        text:
          'Example Widgets Corp announced the close of a $12M Series A ' +
          'funding round in 2023.',
        httpStatus: 200,
        contentHash: 'fixture-hash-s3',
        retrievedAt: '2026-01-01T00:00:00.000Z',
      },
    },
  ] as unknown as RunArtifact['sources'],

  verification: {
    passed: true,
    claimVerifications: [
      { claimId: 'c1', status: 'SUPPORTED', rationale: 'Source s1 states the founding year and city.' },
      { claimId: 'c2', status: 'SUPPORTED', rationale: 'Sources s1 and s2 both describe the platform.' },
      { claimId: 'c3', status: 'SUPPORTED', rationale: 'Source s3 states the $12M Series A in 2023.' },
      { claimId: 'c4', status: 'SUPPORTED', rationale: 'Source s2 states approximately 80 employees.' },
    ],
  } as unknown as RunArtifact['verification'],
};

// ---------------------------------------------------------------------------
// Live caller
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[E5-LIVE] E5 live judge caller');
  console.log('[E5-LIVE] judge version: ' + JUDGE_VERSION);
  console.log('[E5-LIVE] case id: ' + FIXTURE_CASE_ID);

  // Obtain the real provider from the existing selection architecture.
  // This reads credentials from process.env but never prints them.
  const provider = selectLLMProvider(process.env as ProviderEnv);

  const result: JudgeResult = await judge(CASE, ARTIFACT, provider, {
    judgeProvider: process.env.LLM_PROVIDER ?? 'unknown',
    judgeModel:
      process.env.OPENAI_MODEL ??
      process.env.OLLAMA_DEFAULT_MODEL ??
      'unknown',
  });

  // Print only the structured result — no prompt, no source text,
  // no credentials.
  console.log('');
  console.log('[E5-LIVE] JudgeResult:');
  console.log(JSON.stringify(result, null, 2));

  if (result.status === 'completed') {
    console.log('');
    console.log('[E5-LIVE] status: completed');
    process.exit(0);
  }

  console.log('');
  console.log('[E5-LIVE] status: ' + result.status);
  if (result.errorDetail) {
    console.log('[E5-LIVE] errorDetail: ' + result.errorDetail);
  }
  process.exit(1);
}

main().catch((err) => {
  // Never dump the full error object — only its message — to prevent
  // accidental leakage of provider errors that might embed request context.
  const message =
    err instanceof Error && typeof err.message === 'string'
      ? err.message
      : 'unexpected error';
  console.error('[E5-LIVE] FATAL: ' + message);
  process.exit(1);
});
