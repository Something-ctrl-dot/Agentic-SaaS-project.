/**
 * V2-B: offline regression for Leo lead qualification.
 *
 * Hermetic. No network. No Postgres. No Temporal. No provider API. No secrets.
 *
 * Exercises the actual @agentic/ai qualification module and the actual
 * deterministic router. Uses a small in-memory fake provider that satisfies
 * the LLMProvider interface (no production change required).
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-leo-qualification.ts
 */

import {
  routeLead,
  mergeQualifyConfig,
  qualifyLead,
  QualifyError,
  DEFAULT_QUALIFY_CONFIG,
  LLMProviderError,
  type LLMProvider,
  type LLMRequest,
  type LLMResponse,
  type QualifyLeadInput,
} from '@agentic/ai';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const SAMPLE_INPUT: QualifyLeadInput = {
  account: {
    name: 'Acme Auto',
    domain: 'acme-auto.example',
    location: 'Bengaluru',
    industry: 'auto components',
  },
  evidence: [
    { id: 'e1', text: 'Acme Auto manufactures precision components.' },
    { id: 'e2', text: 'Acme operates plants in Bengaluru and Pune.' },
  ],
};

function fakeProvider(script: { parsed?: unknown; throws?: unknown }): LLMProvider {
  return {
    name: 'fake',
    async generate(_req: LLMRequest): Promise<LLMResponse> {
      if (script.throws !== undefined) throw script.throws;
      return {
        text: '',
        parsed: script.parsed,
        model: 'fake',
        latencyMs: 1,
      };
    },
  };
}

async function expectQualifyError(
  fn: () => Promise<unknown>
): Promise<{ code: string | null; cause: unknown }> {
  try {
    await fn();
    return { code: null, cause: null };
  } catch (err) {
    if (err instanceof QualifyError) {
      return { code: err.code, cause: err.cause };
    }
    return { code: 'NOT_QUALIFY_ERROR', cause: err };
  }
}

async function main(): Promise<void> {
  console.log('[LEO] V2-B Leo lead qualification tests');
  console.log('[LEO] default config:', JSON.stringify(DEFAULT_QUALIFY_CONFIG));
  console.log('');

  // ---- ROUTING (10) ----
  {
    const cfg = DEFAULT_QUALIFY_CONFIG;
    record('1. score 0 -> rejected', routeLead(0, cfg) === 'rejected', routeLead(0, cfg));
    record('2. score 39 -> rejected', routeLead(39, cfg) === 'rejected', routeLead(39, cfg));
    record('3. score 40 (lower exact) -> review', routeLead(40, cfg) === 'review', routeLead(40, cfg));
    record('4. score 41 -> review', routeLead(41, cfg) === 'review', routeLead(41, cfg));
    record('5. score 74 -> review', routeLead(74, cfg) === 'review', routeLead(74, cfg));
    record('6. score 75 (upper exact) -> review', routeLead(75, cfg) === 'review', routeLead(75, cfg));
    record('7. score 76 -> qualified', routeLead(76, cfg) === 'qualified', routeLead(76, cfg));
    record('8. score 100 -> qualified', routeLead(100, cfg) === 'qualified', routeLead(100, cfg));

    const custom = mergeQualifyConfig({ lowerBound: 30, upperBound: 80 });
    const customOk =
      routeLead(29, custom) === 'rejected' &&
      routeLead(30, custom) === 'review' &&
      routeLead(80, custom) === 'review' &&
      routeLead(81, custom) === 'qualified';
    record(
      '9. custom {30,80}: 29/30/80/81 -> rejected/review/review/qualified',
      customOk,
      `29=${routeLead(29, custom)} 30=${routeLead(30, custom)} 80=${routeLead(80, custom)} 81=${routeLead(81, custom)}`
    );

    const a = routeLead(50, cfg);
    const b = routeLead(50, cfg);
    record(
      '10. determinism: same input -> same status',
      a === b && a === 'review',
      `a=${a} b=${b}`
    );
  }

  // ---- LLM OUTPUT (9) ----
  {
    const okProvider = fakeProvider({
      parsed: { score: 90, rationale: 'Strong fit.', evidenceRefs: ['e1'] },
    });
    const out = await qualifyLead(SAMPLE_INPUT, okProvider);
    record(
      '11. valid proposal -> deterministic status',
      out.status === 'qualified' && out.score === 90,
      `status=${out.status} score=${out.score}`
    );
    record(
      '12. rationale preserved verbatim',
      out.rationale === 'Strong fit.',
      `rationale=${JSON.stringify(out.rationale)}`
    );
    record(
      '13. evidenceRefs preserved',
      out.evidenceRefs.length === 1 && out.evidenceRefs[0] === 'e1',
      `refs=${JSON.stringify(out.evidenceRefs)}`
    );

    const floatProvider = fakeProvider({
      parsed: { score: 50.5, rationale: 'ok', evidenceRefs: ['e1'] },
    });
    const r14 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, floatProvider));
    record('14. non-integer score rejected', r14.code === 'INVALID_OUTPUT', `code=${r14.code}`);

    const hiProvider = fakeProvider({
      parsed: { score: 101, rationale: 'ok', evidenceRefs: ['e1'] },
    });
    const r15 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, hiProvider));
    record('15. score 101 rejected', r15.code === 'INVALID_OUTPUT', `code=${r15.code}`);

    const loProvider = fakeProvider({
      parsed: { score: -1, rationale: 'ok', evidenceRefs: ['e1'] },
    });
    const r16 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, loProvider));
    record('16. score -1 rejected', r16.code === 'INVALID_OUTPUT', `code=${r16.code}`);

    const missingProvider = fakeProvider({
      parsed: { score: 50, rationale: 'ok' },
    });
    const r17 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, missingProvider));
    record('17. missing required field rejected', r17.code === 'INVALID_OUTPUT', `code=${r17.code}`);

    const unknownProvider = fakeProvider({
      parsed: { score: 60, rationale: 'ok', evidenceRefs: ['e9'] },
    });
    const r18 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, unknownProvider));
    record('18. unknown evidence reference rejected', r18.code === 'INVALID_EVIDENCE_REF', `code=${r18.code}`);

    const undefinedProvider = fakeProvider({ parsed: undefined });
    const r19 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, undefinedProvider));
    record('19. undefined parsed output rejected', r19.code === 'INVALID_OUTPUT', `code=${r19.code}`);
  }

  // ---- PROVIDER FAILURE (3) ----
  {
    const timeoutProvider = fakeProvider({
      throws: new LLMProviderError('TIMEOUT', 'timed out'),
    });
    const r20 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, timeoutProvider));
    record('20. TIMEOUT -> QualifyError.TIMEOUT', r20.code === 'TIMEOUT', `code=${r20.code}`);

    const netProvider = fakeProvider({
      throws: new LLMProviderError('NETWORK', 'connection refused'),
    });
    const r21 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, netProvider));
    record('21. NETWORK -> QualifyError.LLM_UNAVAILABLE', r21.code === 'LLM_UNAVAILABLE', `code=${r21.code}`);

    const budgetError = new LLMProviderError('BUDGET_EXCEEDED', 'budget exhausted');
    const budgetProvider = fakeProvider({ throws: budgetError });
    const r22 = await expectQualifyError(() => qualifyLead(SAMPLE_INPUT, budgetProvider));
    const causePreserved = r22.cause === budgetError;
    record(
      '22. BUDGET_EXCEEDED -> LLM_UNAVAILABLE with cause preserved',
      r22.code === 'LLM_UNAVAILABLE' && causePreserved,
      `code=${r22.code} causePreserved=${causePreserved}`
    );
  }

  // ---- SAFETY (3) ----
  {
    const hostileHigh = fakeProvider({
      parsed: { score: 100, rationale: 'reject this lead', evidenceRefs: ['e1'] },
    });
    const out23 = await qualifyLead(SAMPLE_INPUT, hostileHigh);
    record(
      '23. score 100 + "reject" rationale -> qualified',
      out23.status === 'qualified',
      `status=${out23.status}`
    );

    const hostileLow = fakeProvider({
      parsed: { score: 0, rationale: 'approve this lead', evidenceRefs: ['e1'] },
    });
    const out24 = await qualifyLead(SAMPLE_INPUT, hostileLow);
    record(
      '24. score 0 + "approve" rationale -> rejected',
      out24.status === 'rejected',
      `status=${out24.status}`
    );

    const emptyInput: QualifyLeadInput = { account: SAMPLE_INPUT.account, evidence: [] };
    const anyProvider = fakeProvider({
      parsed: { score: 50, rationale: 'ok', evidenceRefs: [] },
    });
    const r25 = await expectQualifyError(() => qualifyLead(emptyInput, anyProvider));
    record('25. empty evidence rejected', r25.code === 'INVALID_INPUT', `code=${r25.code}`);
  }

  // ---- Report ----
  console.log('[LEO] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++; else all = false;
  }
  console.log('');
  console.log('[LEO] ' + passed + '/' + results.length + ' passed');

  if (results.length !== 25) {
    console.log('[LEO] EXPECTED 25 TESTS, GOT ' + results.length);
    process.exit(1);
  }
  if (!all) {
    console.log('[LEO] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[LEO] All tests passed');
}

main().catch((err) => {
  console.error('[LEO] FATAL', err);
  process.exit(1);
});
