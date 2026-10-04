/**
 * V2-G.4 — E4 live-quality fixtures.
 *
 * Static case definitions for the E4 live quality harness.
 * Each case drives one real research run through the production HTTP API,
 * outbox, dispatcher, Temporal workflow, and activities.
 *
 * No side effects on import. No I/O. Safe to load.
 */

import type { CaseDefinition } from '@agentic/ai';

export interface LiveCase {
  caseDef: CaseDefinition;
  companyName: string;
}

export const LIVE_CASES: LiveCase[] = [
  {
    caseDef: {
      caseId: 'live-stripe',
      caseVersion: '1',
      category: 'live',
      description: 'Research Stripe via the real workflow',
      expected: { terminalStatus: 'COMPLETED' },
      input: { companyName: 'Stripe' },
      evaluatorRefs: ['*'],
      tags: ['live', 'public-company'],
    },
    companyName: 'Stripe',
  },
  {
    caseDef: {
      caseId: 'live-github',
      caseVersion: '1',
      category: 'live',
      description: 'Research GitHub via the real workflow',
      expected: { terminalStatus: 'COMPLETED' },
      input: { companyName: 'GitHub' },
      evaluatorRefs: ['*'],
      tags: ['live', 'public-company'],
    },
    companyName: 'GitHub',
  },
];
