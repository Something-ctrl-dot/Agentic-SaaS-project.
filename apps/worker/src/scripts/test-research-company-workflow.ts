/**
 * Phase 3.8 — researchCompanyWorkflow tests.
 *
 * Strategy: test the deterministic helpers that the workflow delegates to.
 * The workflow itself is a thin orchestrator over proxyActivities, which
 * cannot be unit-tested without a live Temporal test environment (not
 * currently installed). The helpers encapsulate all the deterministic
 * decision logic: query construction, URL canonicalization, dedup, bounds,
 * and company-name validation.
 *
 * Routing and source-ID determinism are also tested — those are pure
 * functions that don't require Temporal.
 */

import {
  buildSearchQueries,
  canonicalizeUrl,
  collectUrlsForFetch,
  validateAndNormalizeCompanyName,
  MAX_FETCHED_PAGES,
  MAX_RESULTS_PER_QUERY,
  MAX_COMPANY_NAME_LENGTH,
  isUsableFetchedSource,
  chunkSourceText,
  extractSourceChunked,
  selectSynthesisBundles,
} from '../workflows/researchCompanyHelpers';
import { deriveSourceId } from '../activities/fetchPageActivity';
import type { Claim, ClaimBundle, FetchPageOutput } from '@agentic/ai';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function assertThrows(name: string, fn: () => unknown, expectedMsg: string): void {
  try {
    fn();
    record(name, false, 'expected throw, got success');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const pass = msg.includes(expectedMsg);
    record(name, pass, 'msg="' + msg.slice(0, 80) + '"');
  }
}

// --- T1: valid company name ---
function t1_validCompanyName(): void {
  console.log('[P38] T1: valid company name');
  const out = validateAndNormalizeCompanyName('  Acme Corp  ');
  record('T1 valid company name', out === 'Acme Corp', 'out="' + out + '"');
}

// --- T2: empty company name rejected ---
function t2_emptyCompanyName(): void {
  console.log('[P38] T2: empty company name rejected');
  assertThrows('T2 empty company name', () => validateAndNormalizeCompanyName('   '), 'must not be empty');
}

// --- T3: over-length company name rejected ---
function t3_longCompanyName(): void {
  console.log('[P38] T3: over-length company name rejected');
  const long = 'x'.repeat(MAX_COMPANY_NAME_LENGTH + 1);
  assertThrows('T3 long company name', () => validateAndNormalizeCompanyName(long), 'exceeds maximum length');
}

// --- T4: exact search query generation ---
function t4_queryGeneration(): void {
  console.log('[P38] T4: search query generation');
  const queries = buildSearchQueries('Acme');
  const expected = [
    'Acme official site',
    'Acme products OR services',
    'Acme news',
  ];
  const pass = queries.length === 3 && queries.every((q, i) => q === expected[i]);
  record('T4 query generation', pass, JSON.stringify(queries));
}

// --- T5: 3 search queries exactly ---
function t5_threeQueries(): void {
  console.log('[P38] T5: exactly 3 search queries');
  const queries = buildSearchQueries('Acme');
  record('T5 three queries', queries.length === 3, 'count=' + queries.length);
}

// --- T6: max 5 results per query enforced by constant ---
function t6_maxResultsConstant(): void {
  console.log('[P38] T6: MAX_RESULTS_PER_QUERY=5');
  record('T6 max results per query', MAX_RESULTS_PER_QUERY === 5, 'value=' + MAX_RESULTS_PER_QUERY);
}

// --- T7: URL canonicalization (protocol/host/path normalization) ---
function t7_canonicalize(): void {
  console.log('[P38] T7: URL canonicalization');
  const a = canonicalizeUrl('https://Example.com/path/');
  const b = canonicalizeUrl('https://example.com/path');
  const c = canonicalizeUrl('http://example.com/path');
  const pass = a === b && a !== c;
  record('T7 canonicalize', pass, 'a=' + a + ' b=' + b + ' c=' + c);
}

// --- T8: URL dedup via canonical key ---
async function t8_dedup(): Promise<void> {
  console.log('[P38] T8: URL dedup');
  const fake = async (_q: string, _m: number) => [
    'https://example.com/a',
    'https://example.com/a/',
    'https://example.com/b',
  ];
  const urls = await collectUrlsForFetch(['q1'], fake);
  record('T8 dedup', urls.length === 2, 'count=' + urls.length);
}

// --- T9: max 5 URLs across all queries ---
async function t9_maxFetched(): Promise<void> {
  console.log('[P38] T9: max 5 URLs total');
  const fake = async (_q: string, _m: number) => [
    'https://a.com/1',
    'https://a.com/2',
    'https://a.com/3',
    'https://a.com/4',
    'https://a.com/5',
    'https://a.com/6',
  ];
  const urls = await collectUrlsForFetch(['q1', 'q2', 'q3'], fake);
  record('T9 max fetched', urls.length === MAX_FETCHED_PAGES, 'count=' + urls.length);
}

// --- T10: preserves ordering across queries ---
async function t10_order(): Promise<void> {
  console.log('[P38] T10: preserves ordering');
  let call = 0;
  const fake = async (_q: string, _m: number) => {
    call++;
    if (call === 1) return ['https://one.com/x', 'https://two.com/y'];
    if (call === 2) return ['https://three.com/z'];
    return [];
  };
  const urls = await collectUrlsForFetch(['q1', 'q2', 'q3'], fake);
  const pass =
    urls.length === 3 &&
    urls[0] === 'https://one.com/x' &&
    urls[1] === 'https://two.com/y' &&
    urls[2] === 'https://three.com/z';
  record('T10 order', pass, JSON.stringify(urls));
}

// --- T11: deterministic source ID ---
function t11_sourceId(): void {
  console.log('[P38] T11: deterministic source ID');
  const a = deriveSourceId('https://example.com/x', 'abc123');
  const b = deriveSourceId('https://example.com/x', 'abc123');
  const c = deriveSourceId('https://example.com/y', 'abc123');
  const d = deriveSourceId('https://example.com/x', 'def456');
  const pass = a === b && a !== c && a !== d && a.startsWith('src-') && a.length === 4 + 24;
  record('T11 source ID', pass, 'a=' + a + ' c=' + c + ' d=' + d);
}

// --- T12: source ID shape ---
function t12_sourceIdShape(): void {
  console.log('[P38] T12: source ID shape');
  const id = deriveSourceId('https://x.com', 'hash');
  const pass = id.startsWith('src-') && id.length === 28 && /^src-[0-9a-f]{24}$/.test(id);
  record('T12 source ID shape', pass, 'id=' + id);
}

// --- T13: empty search results ---
async function t13_emptySearch(): Promise<void> {
  console.log('[P38] T13: empty search results');
  const fake = async (_q: string, _m: number) => [];
  const urls = await collectUrlsForFetch(['q1', 'q2', 'q3'], fake);
  record('T13 empty search', urls.length === 0, 'count=' + urls.length);
}

// --- T14: constants are the approved bounds ---
function t14_bounds(): void {
  console.log('[P38] T14: bounds constants');
  const pass =
    MAX_FETCHED_PAGES === 5 &&
    MAX_RESULTS_PER_QUERY === 5 &&
    MAX_COMPANY_NAME_LENGTH === 200;
  record(
    'T14 bounds',
    pass,
    'fetched=' + MAX_FETCHED_PAGES + ' results=' + MAX_RESULTS_PER_QUERY + ' nameMax=' + MAX_COMPANY_NAME_LENGTH
  );
}

// --- T15: usable source predicate returns true ---
function t15_usableSource(): void {
  console.log('[P38] T15: usable source predicate');
  const pass =
    isUsableFetchedSource({ text: 'Stripe provides payment infrastructure.' }) === true &&
    isUsableFetchedSource({ text: 'a' }) === true;
  record('T15 usable source', pass, 'pass=' + pass);
}

// --- T16: empty source predicate returns false ---
function t16_emptySource(): void {
  console.log('[P38] T16: empty source predicate');
  const pass =
    isUsableFetchedSource({ text: '' }) === false &&
    isUsableFetchedSource({ text: '   ' }) === false &&
    isUsableFetchedSource({ text: '\n\t  \n' }) === false;
  record('T16 empty source', pass, 'pass=' + pass);
}

// --- T17: mixed array preserves only usable entries (structural) ---
function t17_mixedFilter(): void {
  console.log('[P38] T17: mixed usable/empty filtering');
  const candidates = [
    { sourceId: 's-a', source: { text: 'Stripe provides payment infrastructure.' } },
    { sourceId: 's-b', source: { text: '' } },
    { sourceId: 's-c', source: { text: '   \n\t  ' } },
    { sourceId: 's-d', source: { text: 'Stripe processes payments globally.' } },
  ];
  const kept = candidates.filter((c) => isUsableFetchedSource(c.source));
  const pass =
    kept.length === 2 &&
    kept[0].sourceId === 's-a' &&
    kept[1].sourceId === 's-d';
  record('T17 mixed filtering', pass, 'kept=' + kept.map((k) => k.sourceId).join(','));
}
// --- T18: short text -> exactly one identical chunk ---
function t18_shortText(): void {
  console.log('[P38] T18: short text -> 1 chunk');
  const t = 'Stripe provides payment infrastructure.';
  const chunks = chunkSourceText(t);
  const pass = chunks.length === 1 && chunks[0] === t;
  record('T18 short text', pass, 'count=' + chunks.length);
}

// --- T19: long text -> multiple ordered chunks ---
function t19_longText(): void {
  console.log('[P38] T19: long text -> multiple chunks');
  const t = 'abcdefghij'.repeat(2000);
  const chunks = chunkSourceText(t, 5000, 300);
  const pass = chunks.length > 1 && chunks.join('').length >= t.length;
  record('T19 long text', pass, 'count=' + chunks.length);
}

// --- T20: every chunk <= maxChars ---
function t20_maxChunkSize(): void {
  console.log('[P38] T20: every chunk <= maxChars');
  const t = 'x'.repeat(12345);
  const chunks = chunkSourceText(t, 5000, 300);
  const pass = chunks.every((c) => c.length <= 5000);
  record('T20 max chunk size', pass, 'maxLen=' + Math.max(...chunks.map((c) => c.length)));
}

// --- T21: paragraph boundaries preferred ---
function t21_paragraphBoundary(): void {
  console.log('[P38] T21: paragraph boundaries preferred');
  const para1 = 'a'.repeat(3000);
  const para2 = 'b'.repeat(3000);
  const t = para1 + '\n\n' + para2;
  const chunks = chunkSourceText(t, 5000, 0);
  const pass = chunks.length >= 2 && chunks[0].endsWith('\n\n') && chunks[0].length <= 5000;
  record('T21 paragraph boundary', pass, 'firstEndsWith=' + JSON.stringify(chunks[0]?.slice(-4)));
}

// --- T22: deterministic output ---
function t22_deterministic(): void {
  console.log('[P38] T22: deterministic');
  const t = 'Stripe provides payments. '.repeat(500);
  const a = chunkSourceText(t, 5000, 300);
  const b = chunkSourceText(t, 5000, 300);
  const pass = a.length === b.length && a.every((c, i) => c === b[i]);
  record('T22 deterministic', pass, 'count=' + a.length);
}

// --- T23: complete coverage with overlap=0 ---
function t23_coverage(): void {
  console.log('[P38] T23: complete coverage (overlap=0)');
  const t = 'The quick brown fox jumps over the lazy dog. '.repeat(300);
  const chunks = chunkSourceText(t, 4000, 0);
  const reconstructed = chunks.join('');
  const pass = reconstructed === t && chunks.every((c) => c.length <= 4000);
  record('T23 coverage', pass, 'origLen=' + t.length + ' reconstructedLen=' + reconstructed.length);
}

// --- T24: overlap bounded + deterministic ---
function t24_boundedOverlap(): void {
  console.log('[P38] T24: bounded overlap');
  const t = 'abcdefghijklmnop'.repeat(1000);
  const chunks = chunkSourceText(t, 5000, 300);
  const pass = chunks.length > 1 && chunks.length < t.length;
  record('T24 bounded overlap', pass, 'count=' + chunks.length + ' len=' + t.length);
}

// --- T25: empty/whitespace -> no chunks ---
function t25_empty(): void {
  console.log('[P38] T25: empty text -> no chunks');
  const pass =
    chunkSourceText('').length === 0 &&
    chunkSourceText('   ').length === 0 &&
    chunkSourceText('\n\t  \n').length === 0;
  record('T25 empty', pass, 'pass=' + pass);
}

// --- T26: duplicate claim IDs across chunks dedupe deterministically ---
async function t26_dedupe(): Promise<void> {
  console.log('[P38] T26: chunk claim dedup');
  const source: FetchPageOutput = {
    url: 'https://example.com/x',
    finalUrl: 'https://example.com/x',
    title: 't',
    text: 'a'.repeat(10000),
    httpStatus: 200,
    contentHash: 'h',
    retrievedAt: '2026-09-21T00:00:00Z',
  };
  const dupClaim: Claim = { id: 'dup-1', text: 'same claim', sourceIds: ['src-1'] };
  let callCount = 0;
  const callExtract = async (_input: { sourceId: string; source: FetchPageOutput }) => {
    callCount++;
    return { claims: [dupClaim] };
  };
  const result = await extractSourceChunked(source, 'src-1', callExtract, () => false);
  const pass = result.chunksAttempted > 1 && result.claims.length === 1 && result.claims[0].id === 'dup-1';
  record('T26 chunk dedup', pass, 'chunks=' + result.chunksAttempted + ' calls=' + callCount + ' claims=' + result.claims.length);
}

// --- T27: retained claims preserve original sourceId ---
async function t27_sourceIdPreserved(): Promise<void> {
  console.log('[P38] T27: sourceId preserved');
  const source: FetchPageOutput = {
    url: 'https://example.com/y',
    finalUrl: 'https://example.com/y',
    title: 't',
    text: 'b'.repeat(8000),
    httpStatus: 200,
    contentHash: 'h2',
    retrievedAt: '2026-09-21T00:00:00Z',
  };
  let n = 0;
  const callExtract = async (_input: { sourceId: string; source: FetchPageOutput }) => {
    n++;
    return { claims: [{ id: 'c-' + n, text: 'claim ' + n, sourceIds: ['src-original'] }] };
  };
  const result = await extractSourceChunked(source, 'src-original', callExtract, () => false);
  const pass =
    result.claims.length > 1 &&
    result.claims.every((c) => c.sourceIds.length === 1 && c.sourceIds[0] === 'src-original');
  record('T27 sourceId preserved', pass, 'claims=' + result.claims.length);
}

// --- T28: failed chunk is not silently swallowed ---
async function t28_failedChunk(): Promise<void> {
  console.log('[P38] T28: chunk failure semantics');
  const source: FetchPageOutput = {
    url: 'https://example.com/z',
    finalUrl: 'https://example.com/z',
    title: 't',
    text: 'c'.repeat(10000),
    httpStatus: 200,
    contentHash: 'h3',
    retrievedAt: '2026-09-21T00:00:00Z',
  };
  let call = 0;
  const callExtract = async (_input: { sourceId: string; source: FetchPageOutput }) => {
    call++;
    if (call === 1) throw new Error('simulated chunk failure');
    return { claims: [{ id: 'ok-' + call, text: 'from chunk ' + call, sourceIds: ['s'] }] };
  };
  const result = await extractSourceChunked(source, 's', callExtract, () => false);
  const pass =
    result.chunksAttempted > 1 &&
    result.chunksFailed === 1 &&
    result.claims.length === result.chunksAttempted - 1;
  record('T28 chunk failure', pass, 'attempted=' + result.chunksAttempted + ' failed=' + result.chunksFailed + ' claims=' + result.claims.length);
}

// --- T29: default chunk size is 1000 (production default) ---
function t29_defaultChunkSize(): void {
  console.log('[P38] T29: default chunk size is 1000');
  // At default 1000: 1000-char text -> 1 chunk; 1100-char text -> >1 chunk.
  // This test is default-sensitive: it asserts the effective default.
  const short = 'a'.repeat(1000);
  const long = 'b'.repeat(1100);
  const shortChunks = chunkSourceText(short);
  const longChunks = chunkSourceText(long);
  const pass = shortChunks.length === 1 && longChunks.length > 1;
  record('T29 default chunk size', pass, 'short=' + shortChunks.length + ' long=' + longChunks.length);
}

function makeSynthesisBundle(sourceId: string, count: number): ClaimBundle {
  const claims: Claim[] = [];
  for (let i = 0; i < count; i++) {
    claims.push({
      id: sourceId + '-c-' + i,
      text: 'claim text ' + i,
      sourceIds: [sourceId],
    });
  }
  return { sourceId, claims };
}

// --- T30: small bundle unchanged ---
function t30_synthesisBundlesSmall(): void {
  console.log('[P38] T30: small bundle unchanged');
  const b = makeSynthesisBundle('s-1', 100);
  const out = selectSynthesisBundles([b], 200, 500);
  const pass = out.length === 1 && out[0].claims.length === 100;
  record('T30 small bundle unchanged', pass, 'in=100 out=' + out[0].claims.length);
}

// --- T31: large bundle bounded to cap ---
function t31_synthesisBundlesLarge(): void {
  console.log('[P38] T31: large bundle bounded to cap');
  // Isolate count-cap behavior by passing an effectively unlimited
  // character budget (char limit is exercised separately in T35).
  const b = makeSynthesisBundle('s-1', 400);
  const out = selectSynthesisBundles([b], 200, 500, Number.MAX_SAFE_INTEGER);
  const pass = out.length === 1 && out[0].claims.length === 200;
  record('T31 large bundle bounded', pass, 'in=400 out=' + out[0].claims.length);
}

// --- T32: even-spacing preserves first and last coverage ---
function t32_synthesisBundlesEvenSpacing(): void {
  console.log('[P38] T32: even-spacing preserves coverage');
  const b = makeSynthesisBundle('s-1', 400);
  const out = selectSynthesisBundles([b], 200, 500, Number.MAX_SAFE_INTEGER);
  const ids = out[0].claims.map((c) => c.id);
  const pass = ids[0] === 's-1-c-0' && ids[ids.length - 1] === 's-1-c-398';
  record('T32 even spacing', pass, 'first=' + ids[0] + ' last=' + ids[ids.length - 1]);
}

// --- T33: fair share across 5 bundles ---
function t33_synthesisBundlesFairShare(): void {
  console.log('[P38] T33: fair-share across bundles');
  // Isolate count-based behavior by passing an effectively unlimited
  // character budget (char limit is exercised separately in T35).
  const bundles = ['s-1', 's-2', 's-3', 's-4', 's-5'].map((sid) => makeSynthesisBundle(sid, 300));
  const out = selectSynthesisBundles(bundles, 200, 500, Number.MAX_SAFE_INTEGER);
  let total = 0;
  for (const b of out) total += b.claims.length;
  const pass = out.length === 5 && total === 500 && out.every((b) => b.claims.length === 100);
  record('T33 fair share', pass, 'total=' + total + ' perBundle=' + out.map((b) => b.claims.length).join(','));
}

// --- T34: under total cap remains unchanged ---
function t34_synthesisBundlesUnderCap(): void {
  console.log('[P38] T34: under total cap unchanged');
  // Isolate count-based behavior: char budget is exercised in T35.
  const bundles = ['s-1', 's-2', 's-3', 's-4', 's-5'].map((sid) => makeSynthesisBundle(sid, 50));
  const out = selectSynthesisBundles(bundles, 200, 500, Number.MAX_SAFE_INTEGER);
  let total = 0;
  for (const b of out) total += b.claims.length;
  const pass = out.length === 5 && total === 250;
  record('T34 under cap unchanged', pass, 'total=' + total);
}

// --- T35: character budget shrinks a very wide bundle ---
function t35_synthesisCharBudget(): void {
  console.log('[P38] T35: character budget enforced');
  // 3 bundles x 300 claims x ~120 chars text = ~108k chars total.
  // count cap would allow 500 claims; char budget should force far fewer.
  const bundles: ClaimBundle[] = ['s-a', 's-b', 's-c'].map((sid) => {
    const claims: Claim[] = [];
    for (let i = 0; i < 300; i++) {
      claims.push({
        id: sid + '-c-' + i,
        text: 'Acme Corporation disclosed fact number ' + i + ' about its operations and financial position in the annual report.',
        sourceIds: [sid],
      });
    }
    return { sourceId: sid, claims };
  });
  const out = selectSynthesisBundles(bundles);
  let totalChars = 0;
  let totalClaims = 0;
  for (const b of out) {
    for (const c of b.claims) {
      totalChars += c.id.length + c.text.length + 12;
      totalClaims++;
    }
  }
  const pass = totalChars <= 10000 && totalClaims < 500;
  record('T35 char budget', pass, 'claims=' + totalClaims + ' chars=' + totalChars);
}

// --- T36: char budget does not shrink small bundles ---
function t36_synthesisCharBudgetNoop(): void {
  console.log('[P38] T36: char budget no-op for small sets');
  const bundles: ClaimBundle[] = ['s-1', 's-2'].map((sid) => {
    const claims: Claim[] = [];
    for (let i = 0; i < 30; i++) {
      claims.push({ id: sid + '-c-' + i, text: 'short claim ' + i, sourceIds: [sid] });
    }
    return { sourceId: sid, claims };
  });
  const out = selectSynthesisBundles(bundles);
  let total = 0;
  for (const b of out) total += b.claims.length;
  const pass = total === 60;
  record('T36 char budget no-op', pass, 'total=' + total);
}

async function main(): Promise<void> {
  console.log('[P38] Phase 3.8 researchCompanyWorkflow helper tests');

  t1_validCompanyName();
  t2_emptyCompanyName();
  t3_longCompanyName();
  t4_queryGeneration();
  t5_threeQueries();
  t6_maxResultsConstant();
  t7_canonicalize();
  await t8_dedup();
  await t9_maxFetched();
  await t10_order();
  t11_sourceId();
  t12_sourceIdShape();
  await t13_emptySearch();
  t14_bounds();
  t15_usableSource();
  t16_emptySource();
  t17_mixedFilter();
  t18_shortText();
  t19_longText();
  t20_maxChunkSize();
  t21_paragraphBoundary();
  t22_deterministic();
  t23_coverage();
  t24_boundedOverlap();
  t25_empty();
  await t26_dedupe();
  await t27_sourceIdPreserved();
  await t28_failedChunk();
  t29_defaultChunkSize();
  t30_synthesisBundlesSmall();
  t31_synthesisBundlesLarge();
  t32_synthesisBundlesEvenSpacing();
  t33_synthesisBundlesFairShare();
  t34_synthesisBundlesUnderCap();
  t35_synthesisCharBudget();
  t36_synthesisCharBudgetNoop();

  console.log('');
  console.log('[P38] Results:');
  let allPassed = true;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (!r.pass) allPassed = false;
  }
  if (!allPassed) throw new Error('Phase 3.8 tests FAILED');
  console.log('[P38] All tests passed');
}

main().catch((err) => {
  console.error('[P38] FAILED:', err);
  process.exit(1);
});
