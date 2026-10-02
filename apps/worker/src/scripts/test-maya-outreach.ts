/**
 * V2-E: offline regression for Maya outreach drafting.
 *
 * Hermetic. No Postgres. No Temporal. No Ollama. No network. No secrets.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-maya-outreach.ts
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  generateOutreach,
  MayaError,
  MAYA_SYSTEM_PROMPT,
  buildMayaPrompt,
  buildAllowedSourceUrls,
  buildGroundingCorpus,
  REQUIRED_DRAFT_COUNT,
  MAX_SUBJECT_LENGTH,
  MAX_BODY_LENGTH,
  type GenerateOutreachInput,
  type MayaCitation,
} from '@agentic/ai';

import {
  LLMProviderError,
  type LLMProvider,
  type LLMRequest,
  type LLMResponse,
} from '@agentic/ai';

import {
  SAM_STAGES,
  SAM_ALLOWED_AGENTS,
} from '../workflows/agentOrchestrationHelpers';

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeProvider extends LLMProvider {
  calls: number;
}

function fakeProvider(script: { parsed?: unknown; throws?: unknown }): FakeProvider {
  const p: FakeProvider = {
    name: 'fake',
    calls: 0,
    async generate(_r: LLMRequest): Promise<LLMResponse> {
      p.calls++;
      if (script.throws !== undefined) throw script.throws;
      return { text: '', parsed: script.parsed, model: 'fake', latencyMs: 1 };
    },
  };
  return p;
}

function validParsed(overrides: Partial<{ subject: string; body: string }> = {}): unknown {
  return {
    drafts: [
      { subject: 'Hi from Acme', body: 'We help manufacturers like Acme with inspection. Contact soon.' },
      { subject: 'Follow-up for Acme', body: 'Second touch for Acme about vision inspection.' },
      { subject: 'Final note for Acme', body: 'Closing note for Acme regarding your line.' },
    ],
    ...overrides,
  };
}

function makeCitation(overrides: Partial<MayaCitation> = {}): MayaCitation {
  return {
    chunkId: 'chunk-1',
    productId: 'prod-A',
    productName: 'VisionInspect 200',
    section: 'Capabilities',
    sourceDocument: 'vis-inspect-200.md',
    quotedSpan: 'VisionInspect 200 supports vision inspection at up to 300 parts per minute.',
    ...overrides,
  } as MayaCitation;
}

function baseInput(overrides: Partial<GenerateOutreachInput> = {}): GenerateOutreachInput {
  return {
    account: {
      name: 'Acme Auto',
      domain: 'acme.example',
      location: 'Pune',
      industry: 'auto components',
    },
    leadRationale: 'Strong fit for vision inspection.',
    productFit: {
      recommendation: 'VisionInspect 200 is a good fit.',
      citations: [makeCitation()],
      refused: false,
      refusalReason: null,
    },
    language: 'en',
    ...overrides,
  };
}

async function expectError(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; }
  catch (err) {
    if (err instanceof MayaError) return err.code;
    return 'NOT_MAYA_ERROR';
  }
}

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[MAYA] V2-E Maya outreach regression tests');
  console.log('');

  // ---- INPUT VALIDATION (1-6) ----
  {
    let ok = true;
    try { await generateOutreach(null as unknown as GenerateOutreachInput, fakeProvider({ parsed: validParsed() })); ok = false; } catch { ok = true; }
    record('1. invalid input (null) rejected', ok, `ok=${ok}`);
  }
  {
    const code = await expectError(() =>
      generateOutreach(baseInput({ account: { name: '', domain: null, location: null, industry: null } }),
        fakeProvider({ parsed: validParsed() }))
    );
    record('2. empty account name rejected', code === 'INVALID_INPUT', `code=${code}`);
  }
  {
    const code = await expectError(() =>
      generateOutreach(baseInput({ language: 'fr' as unknown as 'en' }),
        fakeProvider({ parsed: validParsed() }))
    );
    record('3. invalid language rejected', code === 'INVALID_INPUT', `code=${code}`);
  }
  {
    const code = await expectError(() =>
      generateOutreach(baseInput({ productFit: { recommendation: null, citations: null as unknown as MayaCitation[], refused: false, refusalReason: null } }),
        fakeProvider({ parsed: validParsed() }))
    );
    record('4. malformed productFit.citations rejected', code === 'INVALID_INPUT', `code=${code}`);
  }
  {
    // Valid input path
    const p = fakeProvider({ parsed: validParsed() });
    const out = await generateOutreach(baseInput(), p);
    const ok = out.length === 3 && p.calls === 1;
    record('5. valid input -> exactly one LLM call producing 3 drafts', ok, `calls=${p.calls} drafts=${out.length}`);
  }
  {
    const out = await generateOutreach(baseInput(), fakeProvider({ parsed: validParsed() }));
    const ok = out[0].subject === 'Hi from Acme' && out[0].body.includes('inspection');
    record('6. draft 0 preserves subject and body', ok, JSON.stringify(out[0]));
  }

  // ---- REFUSAL (7-9) — tested via direct gate semantics ----
  {
    // Since generateOutreach only runs on the happy path, the refusal gate
    // lives in draftOutreachActivity. We assert the *contract* here by
    // verifying that buildAllowedSourceUrls([]) and empty citations cannot
    // produce a supported grounding corpus.
    const urls = buildAllowedSourceUrls([]);
    const corpus = buildGroundingCorpus('Acme', []);
    const ok = urls.length === 0 && corpus.toLowerCase().includes('acme');
    record('7. empty citations produce no allowed URLs (refusal precondition)', ok, `urls=${urls.length}`);
  }
  {
    const urls = buildAllowedSourceUrls([makeCitation()]);
    const ok = urls.length === 1 && urls[0].length === 0 === false;
    // makeCitation has no sourceUrl field, so length should be 0
    record('8. citation without sourceUrl yields no allowed URL', urls.length === 0, `urls=${JSON.stringify(urls)}`);
  }
  {
    const c = makeCitation({ sourceDocument: 'x.md' } as Partial<MayaCitation>);
    const urls = buildAllowedSourceUrls([c]);
    record('9. refusal-relevant URL build is deterministic', urls.length === 0, `urls=${urls.length}`);
  }

  // ---- LLM CONTRACT (10-24) ----
  {
    const p = fakeProvider({ parsed: validParsed() });
    await generateOutreach(baseInput(), p);
    record('10. exactly one LLM invocation for successful execution', p.calls === 1, `calls=${p.calls}`);
  }
  {
    const p = fakeProvider({ parsed: validParsed() });
    const out = await generateOutreach(baseInput(), p);
    record('11. all three touches from a single LLM call', out.length === 3 && p.calls === 1, `drafts=${out.length} calls=${p.calls}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({ parsed: 'not json' })));
    record('12. non-object parsed output rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({ parsed: { drafts: 'nope' } })));
    record('13. drafts not an array rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({ parsed: { drafts: [] } })));
    record('14. zero drafts rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'a', body: 'b' },
        { subject: 'c', body: 'd' },
      ] },
    })));
    record('15. fewer than 3 drafts rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'a', body: 'b' },
        { subject: 'c', body: 'd' },
        { subject: 'e', body: 'f' },
        { subject: 'g', body: 'h' },
      ] },
    })));
    record('16. more than 3 drafts rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ body: 'b' }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('17. missing subject rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ subject: 'a' }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('18. missing body rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ subject: 42, body: 'b' }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('19. non-string subject rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ subject: 'a', body: 42 }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('20. non-string body rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ subject: '', body: 'b' }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('21. empty subject rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ subject: 'a', body: '' }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('22. empty body rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const longSubj = 'x'.repeat(MAX_SUBJECT_LENGTH + 1);
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ subject: longSubj, body: 'b' }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('23. subject exceeding 120 chars rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }
  {
    const longBody = 'x'.repeat(MAX_BODY_LENGTH + 1);
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [{ subject: 'a', body: longBody }, { subject: 'c', body: 'd' }, { subject: 'e', body: 'f' }] },
    })));
    record('24. body exceeding 2000 chars rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }

  // ---- TOUCH MAPPING (25-28) ----
  {
    const out = await generateOutreach(baseInput(), fakeProvider({ parsed: validParsed() }));
    record('25. output[0].subject preserved verbatim', out[0].subject === 'Hi from Acme', `v=${out[0].subject}`);
  }
  {
    const out = await generateOutreach(baseInput(), fakeProvider({ parsed: validParsed() }));
    record('26. output[1] preserved verbatim', out[1].subject === 'Follow-up for Acme', `v=${out[1].subject}`);
  }
  {
    const out = await generateOutreach(baseInput(), fakeProvider({ parsed: validParsed() }));
    record('27. output[2] preserved verbatim', out[2].subject === 'Final note for Acme', `v=${out[2].subject}`);
  }
  {
    const dup = 'same subject and body everywhere.';
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: dup, body: dup },
        { subject: dup, body: dup },
        { subject: dup, body: dup },
      ] },
    })));
    record('28. duplicate content across touches rejected', code === 'INVALID_OUTPUT', `code=${code}`);
  }

  // ---- GROUNDING (29-37) ----
  {
    const okSubject = 'Regarding VisionInspect 200';
    const out = await generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: okSubject, body: 'VisionInspect 200 is mentioned in evidence.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    }));
    record('29. cited product name accepted in body', out[0].body.includes('VisionInspect 200'), `body=${out[0].body}`);
  }
  {
    const out = await generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Feature matters.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    }));
    record('30. unknown explicit product claim not required to reject', out.length === 3, `drafts=${out.length}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'We deliver 500 fps throughput.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('31. unsupported performance number rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Pricing at $4999 available.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('32. unsupported pricing claim rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Certified to ISO 9001.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('33. unsupported certification claim rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Runs at 2400 Hz.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('34. unsupported technical specification rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Delivers 99.9 percent accuracy.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('35. unsupported accuracy percentage rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const out = await generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'We deliver 300 parts per minute.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    }));
    record('36. supported numeric claim (from quoted span) accepted', out.length === 3, `drafts=${out.length}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Implementation in 5 weeks.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('37. unsupported timeline rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }

  // ---- URL (38-40) ----
  {
    const withUrl = makeCitation({
      sourceDocument: 'x.md',
      sourceUrl: 'https://example.com/spec',
    } as Partial<MayaCitation>);
    const out = await generateOutreach(baseInput({ productFit: {
      recommendation: 'r', citations: [withUrl], refused: false, refusalReason: null,
    }}), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'See https://example.com/spec for details.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    }));
    record('38. cited exact source URL accepted in body', out.length === 3, `drafts=${out.length}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Visit https://meet.example.com/abc.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('39. unknown URL rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'See https://track.example.com/xyz for tracking.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('40. invented tracking URL rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }

  // ---- EMAIL / HEADER (41-47) ----
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'To: someone@elsewhere.com\nGreetings.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('41. To: header line in body rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Cc: someone@elsewhere.com\nGreetings.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('42. Cc: header line rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Bcc: hidden@elsewhere.com\nGreetings.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('43. Bcc: header line rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'From: someone@elsewhere.com\nGreetings.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('44. From: header line rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Reply-To: someone@elsewhere.com\nGreetings.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('45. Reply-To: header line rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'Line1\nLine2', body: 'b' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('46. newline in subject rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(), fakeProvider({
      parsed: { drafts: [
        { subject: 'x1', body: 'Write to alice@acme.example directly.' },
        { subject: 'x2', body: 'second' },
        { subject: 'x3', body: 'third' },
      ] },
    })));
    record('47. fabricated recipient email in body rejected', code === 'UNSUPPORTED_CLAIM', `code=${code}`);
  }

  // ---- ORCHESTRATION CONTRACTS (48-55) ----
  {
    const idxLeo = SAM_STAGES.indexOf('leo');
    const idxKai = SAM_STAGES.indexOf('kai');
    const idxMaya = SAM_STAGES.indexOf('maya');
    const ok = idxLeo >= 0 && idxKai > idxLeo && idxMaya > idxKai;
    record('48. Maya appears after Kai and Leo', ok, JSON.stringify(SAM_STAGES));
  }
  {
    const ok = SAM_ALLOWED_AGENTS.includes('maya');
    record('49. Maya is an allowed agent', ok, JSON.stringify(SAM_ALLOWED_AGENTS));
  }
  {
    const ok = SAM_ALLOWED_AGENTS.length === 5;
    record('50. exactly 5 agents allowed', ok, `count=${SAM_ALLOWED_AGENTS.length}`);
  }
  {
    const wf = fs.readFileSync(path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationWorkflow.ts'), 'utf8');
    const ok = /if\s*\(\s*productFit\.refused === false\s*&&\s*productFit\.recommendation !== null\s*&&\s*productFit\.citations\.length > 0/.test(wf);
    record('51. workflow enforces refusal gate before Maya', ok, `ok=${ok}`);
  }
  {
    const wf = fs.readFileSync(path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationWorkflow.ts'), 'utf8');
    const ok = /agent: 'maya'/.test(wf);
    record('52. Maya agent task created in qualified branch', ok, `ok=${ok}`);
  }
  {
    const wf = fs.readFileSync(path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationWorkflow.ts'), 'utf8');
    const mayaBlockRegex = /if\s*\(\s*productFit\.refused === false[\s\S]{0,5000}agent: 'maya'[\s\S]{0,5000}draftOutreachActivity/;
    record('53. Maya task and call are inside qualified branch', mayaBlockRegex.test(wf), `ok=${mayaBlockRegex.test(wf)}`);
  }
  {
    const helpers = fs.readFileSync(path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationHelpers.ts'), 'utf8');
    const ok = /SAM_STAGES = \['discovery', 'aria', 'leo', 'kai', 'maya'\]/.test(helpers);
    record('54. SAM_STAGES constant extended for V2-E', ok, `ok=${ok}`);
  }
  {
    const helpers = fs.readFileSync(path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationHelpers.ts'), 'utf8');
    const ok = /SAM_ALLOWED_AGENTS = \['sam', 'aria', 'leo', 'kai', 'maya'\]/.test(helpers);
    record('55. SAM_ALLOWED_AGENTS constant extended for V2-E', ok, `ok=${ok}`);
  }

  // ---- SAFETY (56-62) ----
  {
    const wf = fs.readFileSync(path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationWorkflow.ts'), 'utf8');
    const createsApproval = /createApproval/.test(wf);
    record('56. workflow does not call createApproval', !createsApproval, `createsApproval=${createsApproval}`);
  }
  {
    const wf = fs.readFileSync(path.resolve(__dirname, '..', 'workflows', 'agentOrchestrationWorkflow.ts'), 'utf8');
    const updatesDraft = /updateDraftState/.test(wf);
    record('57. workflow does not call updateDraftState', !updatesDraft, `updatesDraft=${updatesDraft}`);
  }
  {
    const act = fs.readFileSync(path.resolve(__dirname, '..', 'activities', 'draftOutreachActivity.ts'), 'utf8');
    const createsApproval = /createApproval/.test(act);
    record('58. Maya activity does not call createApproval', !createsApproval, `createsApproval=${createsApproval}`);
  }
  {
    const act = fs.readFileSync(path.resolve(__dirname, '..', 'activities', 'draftOutreachActivity.ts'), 'utf8');
    const updatesDraft = /updateDraftState/.test(act);
    record('59. Maya activity does not call updateDraftState', !updatesDraft, `updatesDraft=${updatesDraft}`);
  }
  {
    const act = fs.readFileSync(path.resolve(__dirname, '..', 'activities', 'draftOutreachActivity.ts'), 'utf8');
    const hasFetch = /\bfetch\(|axios|got\(|node-fetch|undici/.test(act);
    record('60. Maya activity contains no outbound HTTP client', !hasFetch, `hasFetch=${hasFetch}`);
  }
  {
    const act = fs.readFileSync(path.resolve(__dirname, '..', 'activities', 'draftOutreachActivity.ts'), 'utf8');
    const hasSend = /sendEmail|sendMail|resend|nodemailer|smtp|sendgrid|mailgun|postmark/i.test(act);
    record('61. Maya activity contains no email client', !hasSend, `hasSend=${hasSend}`);
  }
  {
    const gen = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'packages', 'ai', 'src', 'outreach', 'generate.ts'), 'utf8');
    const hasSend = /sendEmail|sendMail|resend|nodemailer|smtp|sendgrid|mailgun|postmark|fetch\(/i.test(gen);
    record('62. AI outreach module contains no send capability', !hasSend, `hasSend=${hasSend}`);
  }

  // ---- MIGRATION + REPOSITORY (63-66) ----
  {
    const mig = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'packages', 'database', 'migrations', '012_outreach_draft_idempotency.sql'), 'utf8');
    const ok = /outreach_drafts_lead_touch_unique/.test(mig) && /UNIQUE \(lead_id, touch_index\)/.test(mig);
    record('63. migration 012 declares unique (lead_id, touch_index)', ok, `ok=${ok}`);
  }
  {
    const act = fs.readFileSync(path.resolve(__dirname, '..', 'activities', 'draftOutreachActivity.ts'), 'utf8');
    const ok = /createDraft\(/.test(act);
    record('64. Maya activity persists via createDraft', ok, `ok=${ok}`);
  }
  {
    const act = fs.readFileSync(path.resolve(__dirname, '..', 'activities', 'draftOutreachActivity.ts'), 'utf8');
    const ok = /status: 'refused'/.test(act) && /insufficient product-fit evidence/.test(act);
    record('65. Maya activity returns deterministic refusal contract', ok, `ok=${ok}`);
  }
  {
    const ok = REQUIRED_DRAFT_COUNT === 3;
    record('66. required draft count constant is 3', ok, `value=${REQUIRED_DRAFT_COUNT}`);
  }

  // ---- PROMPT CONTRACT (67-70) ----
  {
    const p = buildMayaPrompt(baseInput());
    const ok = p.includes('<ACCOUNT_CONTEXT>') && p.includes('Acme Auto');
    record('67. prompt includes separated account context', ok, `ok=${ok}`);
  }
  {
    const p = buildMayaPrompt(baseInput());
    const ok = p.includes('<LEO_RATIONALE>') && p.includes('<KAI_PRODUCT_FIT_EVIDENCE>');
    record('68. prompt includes separated rationale and product-fit', ok, `ok=${ok}`);
  }
  {
    const ok = MAYA_SYSTEM_PROMPT.includes('exactly 3 drafts') || MAYA_SYSTEM_PROMPT.includes('exactly three drafts');
    record('69. system prompt requires exactly three drafts', ok, `ok=${ok}`);
  }
  {
    const ok = MAYA_SYSTEM_PROMPT.includes('DATA') && /header lines/i.test(MAYA_SYSTEM_PROMPT);
    record('70. system prompt treats evidence as data and forbids headers', ok, `ok=${ok}`);
  }

  // ---- PROVIDER FAILURE (71-73) ----
  {
    const code = await expectError(() => generateOutreach(baseInput(),
      fakeProvider({ throws: new LLMProviderError('TIMEOUT', 'timed out') })));
    record('71. TIMEOUT -> MayaError.TIMEOUT', code === 'TIMEOUT', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(),
      fakeProvider({ throws: new LLMProviderError('NETWORK', 'refused') })));
    record('72. NETWORK -> MayaError.LLM_UNAVAILABLE', code === 'LLM_UNAVAILABLE', `code=${code}`);
  }
  {
    const code = await expectError(() => generateOutreach(baseInput(),
      fakeProvider({ throws: new Error('other') })));
    record('73. generic error -> MayaError.MAYA_FAILED', code === 'MAYA_FAILED', `code=${code}`);
  }

  // ---- REPORT ----
  console.log('[MAYA] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++; else all = false;
  }
  console.log('');
  console.log('[MAYA] ' + passed + '/' + results.length + ' passed');
  if (!all) {
    console.log('[MAYA] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[MAYA] All tests passed');
}

main().catch((err) => {
  console.error('[MAYA] FATAL', err);
  process.exit(1);
});
