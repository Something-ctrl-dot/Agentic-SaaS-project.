/**
 * V2-C: offline regression for Sam agent orchestration.
 *
 * Hermetic. No network. No Postgres. No Temporal. No provider API.
 *
 * Exercises the pure helpers plus source-text contract assertions against
 * the workflow and dispatcher files (same pattern as V2-A's CRM tests).
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-agent-orchestration.ts
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  parseAgentPrompt,
  buildDiscoveryQueries,
  buildAriaQueriesForCompany,
  candidateFromSearchResult,
  dedupeAndLimitCandidates,
  buildEvidenceFromClaims,
  extractDomain,
  MAX_COMPANIES,
  DEFAULT_COUNT,
  SAM_STAGES,
  SAM_ALLOWED_AGENTS,
  type DiscoveredCandidate,
} from '../workflows/agentOrchestrationHelpers';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const SAMPLE =
  'Find 20 auto-component manufacturers in Bengaluru and Pune who could use vision inspection.';

function main(): void {
  console.log('[SAM] V2-C agent orchestration tests');
  console.log('');

  // ---- PROMPT / DISCOVERY (1-12) ----
  {
    const i = parseAgentPrompt(SAMPLE);
    record('1. parse requested company count', i.count === 20, `count=${i.count}`);
  }
  {
    const i = parseAgentPrompt('Find 5 manufacturers in Mumbai.');
    const ok = i.locations.length === 1 && i.locations[0] === 'Mumbai';
    record('2. parse one location', ok, JSON.stringify(i.locations));
  }
  {
    const i = parseAgentPrompt(SAMPLE);
    const ok =
      i.locations.length === 2 &&
      i.locations.includes('Bengaluru') &&
      i.locations.includes('Pune');
    record('3. parse multiple locations', ok, JSON.stringify(i.locations));
  }
  {
    const i = parseAgentPrompt(SAMPLE);
    const ok = i.industry === 'auto-component manufacturers';
    record('4. parse industry/category', ok, `industry=${JSON.stringify(i.industry)}`);
  }
  {
    const i = parseAgentPrompt(SAMPLE);
    record('5. parse use-case keywords', i.useCase === 'vision inspection', `useCase=${JSON.stringify(i.useCase)}`);
  }
  {
    let threw = false;
    try {
      parseAgentPrompt('');
    } catch {
      threw = true;
    }
    record('6. empty prompt rejected', threw, `threw=${threw}`);
  }
  {
    const i = parseAgentPrompt('Find 1000 companies in Bangalore.');
    const ok = i.count === MAX_COMPANIES;
    record('7. maximum company count enforced', ok, `count=${i.count} max=${MAX_COMPANIES}`);
  }
  {
    const a = parseAgentPrompt(SAMPLE);
    const b = parseAgentPrompt(SAMPLE);
    record('8. deterministic parsing', JSON.stringify(a) === JSON.stringify(b), 'identical');
  }
  {
    const i = parseAgentPrompt('Find manufacturers in Bangalore.');
    record('9. no count present uses default', i.count === DEFAULT_COUNT, `count=${i.count} default=${DEFAULT_COUNT}`);
  }
  {
    const c = candidateFromSearchResult({
      url: 'https://www.example.com/about',
      title: 'Example Corp - Home',
    });
    const ok = c !== null && c.companyName === 'Example Corp';
    record('10. candidate normalization (title preferred)', ok, JSON.stringify(c));
  }
  {
    const c = candidateFromSearchResult({
      url: 'https://www.beta-mfg.example/page',
      title: '',
    });
    const ok = c !== null && c.companyName === 'beta-mfg';
    record('11. candidate normalization (domain fallback)', ok, JSON.stringify(c));
  }
  {
    const c = candidateFromSearchResult({ url: '', title: 'Example' });
    record('12. missing URL yields no candidate', c === null, `c=${JSON.stringify(c)}`);
  }

  // ---- DEDUPE / LIMIT (13-14) ----
  {
    const cands: DiscoveredCandidate[] = [
      { companyName: 'Acme', sourceUrl: 'https://a1', sourceTitle: 'Acme' },
      { companyName: 'acme', sourceUrl: 'https://a2', sourceTitle: 'Acme 2' },
      { companyName: 'Beta', sourceUrl: 'https://b1', sourceTitle: 'Beta' },
    ];
    const out = dedupeAndLimitCandidates(cands, 10);
    const ok = out.length === 2 && out[0].companyName === 'Acme';
    record('13. duplicate candidate removal', ok, `len=${out.length}`);
  }
  {
    const cands: DiscoveredCandidate[] = [
      { companyName: 'A', sourceUrl: '', sourceTitle: '' },
      { companyName: 'B', sourceUrl: '', sourceTitle: '' },
      { companyName: 'C', sourceUrl: '', sourceTitle: '' },
    ];
    const out = dedupeAndLimitCandidates(cands, 2);
    record('14. candidate limit enforced', out.length === 2, `len=${out.length}`);
  }

  // ---- EVIDENCE (15-17) ----
  {
    const e = buildEvidenceFromClaims([
      { id: 'c1', text: 'one', sourceIds: ['s1'] },
      { id: 'c2', text: 'two', sourceIds: ['s1'] },
    ] as any);
    const ok =
      e.length === 2 &&
      e[0].id === 'c1' &&
      e[0].text === 'one' &&
      e[1].id === 'c2';
    record('15. claims → evidence mapping', ok, JSON.stringify(e));
  }
  {
    const e = buildEvidenceFromClaims([
      { id: 'z', text: 'z', sourceIds: ['s'] },
      { id: 'a', text: 'a', sourceIds: ['s'] },
    ] as any);
    const ok = e[0].id === 'z' && e[1].id === 'a';
    record('16. evidence order preserved', ok, JSON.stringify(e.map((x) => x.id)));
  }
  {
    const e = buildEvidenceFromClaims([]);
    const ok = Array.isArray(e) && e.length === 0;
    record('17. empty claims handled safely', ok, `len=${e.length}`);
  }

  // ---- STAGE / AGENT ALLOWLIST (18-19) ----
  {
    const ok =
      SAM_STAGES.length === 5 &&
      SAM_STAGES[0] === 'discovery' &&
      SAM_STAGES[1] === 'aria' &&
      SAM_STAGES[2] === 'leo' &&
      SAM_STAGES[3] === 'kai' &&
      SAM_STAGES[4] === 'maya';
    record('18. fixed stage order (discovery → aria → leo → kai → maya)', ok, JSON.stringify(SAM_STAGES));
  }
  {
    const ok =
      SAM_ALLOWED_AGENTS.length === 5 &&
      SAM_ALLOWED_AGENTS.includes('sam') &&
      SAM_ALLOWED_AGENTS.includes('aria') &&
      SAM_ALLOWED_AGENTS.includes('leo') &&
      SAM_ALLOWED_AGENTS.includes('kai') &&
      SAM_ALLOWED_AGENTS.includes('maya');
    record('19. allowed agents are exactly sam/aria/leo/kai/maya', ok, JSON.stringify(SAM_ALLOWED_AGENTS));
  }

  // ---- DISCOVERY QUERIES (20-21) ----
  {
    const i = parseAgentPrompt(SAMPLE);
    const q = buildDiscoveryQueries(i);
    const ok =
      q.length === 2 &&
      q[0].includes('Bengaluru') &&
      q[1].includes('Pune') &&
      q[0].includes('vision inspection');
    record('20. discovery queries per location', ok, JSON.stringify(q));
  }
  {
    const i = parseAgentPrompt('Find 5 companies.');
    const q = buildDiscoveryQueries(i);
    record('21. discovery queries without locations', q.length === 1, JSON.stringify(q));
  }

  // ---- SOURCE-TEXT CONTRACT (22-25) ----
  const WF_PATH = path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationWorkflow.ts');
  const wfSrc = fs.existsSync(WF_PATH) ? fs.readFileSync(WF_PATH, 'utf8') : '';

  {
    // V2-E: Kai and Maya are both legitimate stages.
    const hasKai = /['"]kai['"]/.test(wfSrc);
    const hasMaya = /['"]maya['"]/.test(wfSrc);
    const kaiInvoked = /retrieveProductChunksActivity|assessProductFitActivity/.test(wfSrc);
    const mayaInvoked = /draftOutreachActivity/.test(wfSrc);
    const ok = hasKai && hasMaya && kaiInvoked && mayaInvoked;
    record(
      '22. Kai and Maya are both legitimate stages',
      ok,
      `hasKai=${hasKai} hasMaya=${hasMaya} kaiInvoked=${kaiInvoked} mayaInvoked=${mayaInvoked}`
    );
  }

  {
    // V2-D: Kai must be invoked only inside the qualified branch.
    const qualifiedGuard = /qual\.status\s*===\s*'qualified'/.test(wfSrc);
    const kaiAfterLeo = /qualifyLeadActivity[\s\S]{0,4000}retrieveProductChunksActivity/.test(wfSrc);
    const ok = qualifiedGuard && kaiAfterLeo;
    record(
      '22b. Kai runs only for qualified leads and after Leo',
      ok,
      `qualifiedGuard=${qualifiedGuard} kaiAfterLeo=${kaiAfterLeo}`
    );
  }

  {
    // V2-D: Kai must not run for rejected or review branches.
    const kaiInsideQualified = /if\s*\(\s*qual\.status\s*===\s*'qualified'\s*\)\s*\{[\s\S]{0,5000}assessProductFitActivity/.test(wfSrc);
    record(
      '22c. Kai invocation is scoped inside the qualified branch',
      kaiInsideQualified,
      `kaiInsideQualified=${kaiInsideQualified}`
    );
  }
  {
    const writesApprovals = /app\.approvals/.test(wfSrc);
    const writesProductFits = /app\.product_fits/.test(wfSrc);
    const ok = !writesApprovals && !writesProductFits;
    record('23. no approvals or product_fits writes', ok, `approvals=${writesApprovals} product_fits=${writesProductFits}`);
  }
  {
    const usesLLM = /getLLMProvider/.test(wfSrc);
    record('24. Sam itself has no LLM dependency', !usesLLM, `usesLLM=${usesLLM}`);
  }
  {
    const hasOrg = /organizationId/.test(wfSrc);
    const hasTask = /taskId/.test(wfSrc);
    record('25. workflow propagates organizationId and taskId', hasOrg && hasTask, `org=${hasOrg} task=${hasTask}`);
  }

  // ---- report ----
  console.log('[SAM] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++; else all = false;
  }
  console.log('');
  console.log('[SAM] ' + passed + '/' + results.length + ' passed');

  if (!all) {
    console.log('[SAM] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[SAM] All tests passed');
}

main();
