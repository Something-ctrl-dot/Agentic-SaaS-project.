/**
 * V2-G.5 — Baseline EvaluationResult fixtures.
 *
 * Static, deterministic historical baselines for the comparator. These are
 * illustrative fixtures used by the comparator tests to exercise different
 * classification paths.
 *
 * No I/O. No side effects on import.
 */

import type { EvaluationResult } from '@agentic/ai';

export const COMPARATOR_BASELINES: Record<string, EvaluationResult> = {
  // Fully-passing baseline with numeric signals.
  'baseline-passing': {
    caseId: 'baseline-passing',
    caseVersion: '1',
    evaluatorVersion: '1.0.0',
    hardContractResults: [
      { name: 'schemaShapeValid', pass: true, detail: 'structural shape ok' },
      { name: 'terminalStateContract', pass: true, detail: 'terminal state satisfied' },
      { name: 'verificationConsistency', pass: true, detail: 'verification consistent' },
    ],
    signalResults: [
      { name: 'claimCount', value: 10, unit: 'count' },
      { name: 'sourceCount', value: 5, unit: 'count' },
    ],
    overallHardPass: true,
  },

  // Baseline with one failing contract — used to test improvements.
  'baseline-with-failure': {
    caseId: 'baseline-with-failure',
    caseVersion: '1',
    evaluatorVersion: '1.0.0',
    hardContractResults: [
      { name: 'schemaShapeValid', pass: true, detail: 'structural shape ok' },
      { name: 'terminalStateContract', pass: false, detail: 'COMPLETED requires a verification artifact' },
    ],
    signalResults: [],
    overallHardPass: false,
  },

  // Baseline with rich numeric signals — used for tolerance tests.
  'baseline-with-signals': {
    caseId: 'baseline-with-signals',
    caseVersion: '1',
    evaluatorVersion: '1.0.0',
    hardContractResults: [
      { name: 'schemaShapeValid', pass: true, detail: 'structural shape ok' },
    ],
    signalResults: [
      { name: 'claimCount', value: 100, unit: 'count' },
      { name: 'sourceCount', value: 20, unit: 'count' },
      { name: 'verificationCount', value: 80, unit: 'count' },
    ],
    overallHardPass: true,
  },
};
