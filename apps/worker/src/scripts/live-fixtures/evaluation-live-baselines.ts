/**
 * V2-G.6 — Live EvaluationResult baselines.
 *
 * Static, deterministic historical baselines keyed by live case ID.
 * Consumed by the E4 live quality harness to compare current live runs
 * against a fixed reference. The comparison is informational only.
 *
 * No I/O. No side effects on import. Safe to load.
 *
 * These baselines are illustrative references matching the two live cases
 * in ./evaluation-live-cases.ts. They capture a representative "healthy"
 * EvaluationResult for each case. Update them deliberately if the reference
 * run materially changes.
 */

import type { EvaluationResult } from '@agentic/ai';

export const LIVE_BASELINES: Record<string, EvaluationResult> = {
  'live-stripe': {
    caseId: 'live-stripe',
    caseVersion: '1',
    evaluatorVersion: '1.0.0',
    hardContractResults: [
      { name: 'schemaShapeValid', pass: true, detail: 'structural shape ok' },
      { name: 'terminalStateContract', pass: true, detail: 'terminal status satisfies contract' },
      { name: 'verificationConsistency', pass: true, detail: 'verification consistent' },
      { name: 'claimReferenceIntegrity', pass: true, detail: 'all section claim references resolve' },
      { name: 'claimSourceIntegrity', pass: true, detail: 'all claim source references resolve' },
      { name: 'verificationClaimIntegrity', pass: true, detail: 'all verification claim references resolve, no duplicates' },
    ],
    signalResults: [
      { name: 'claimCount', value: 12, unit: 'count' },
      { name: 'sourceCount', value: 5, unit: 'count' },
      { name: 'verificationCount', value: 12, unit: 'count' },
    ],
    overallHardPass: true,
  },
  'live-github': {
    caseId: 'live-github',
    caseVersion: '1',
    evaluatorVersion: '1.0.0',
    hardContractResults: [
      { name: 'schemaShapeValid', pass: true, detail: 'structural shape ok' },
      { name: 'terminalStateContract', pass: true, detail: 'terminal status satisfies contract' },
      { name: 'verificationConsistency', pass: true, detail: 'verification consistent' },
      { name: 'claimReferenceIntegrity', pass: true, detail: 'all section claim references resolve' },
      { name: 'claimSourceIntegrity', pass: true, detail: 'all claim source references resolve' },
      { name: 'verificationClaimIntegrity', pass: true, detail: 'all verification claim references resolve, no duplicates' },
    ],
    signalResults: [
      { name: 'claimCount', value: 10, unit: 'count' },
      { name: 'sourceCount', value: 5, unit: 'count' },
      { name: 'verificationCount', value: 10, unit: 'count' },
    ],
    overallHardPass: true,
  },
};
