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
} from '../workflows/researchCompanyHelpers';
import { deriveSourceId } from '../activities/fetchPageActivity';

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
