import { ApplicationFailure } from '@temporalio/common';
import type { Claim, ClaimBundle, FetchPageOutput } from '@agentic/ai';

export const MAX_FETCHED_PAGES = 5;
export const MAX_RESULTS_PER_QUERY = 5;
export const MAX_COMPANY_NAME_LENGTH = 200;

export function buildSearchQueries(companyName: string): string[] {
  return [
    companyName + ' official site',
    companyName + ' products OR services',
    companyName + ' news',
  ];
}

export function canonicalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '');
    return u.protocol + '//' + u.host.toLowerCase() + path + u.search;
  } catch {
    return url;
  }
}

export function validateAndNormalizeCompanyName(raw: string): string {
  const companyName = (raw || '').trim();
  if (!companyName) {
    throw ApplicationFailure.nonRetryable(
      'companyName must not be empty',
      'INVALID_INPUT'
    );
  }
  if (companyName.length > MAX_COMPANY_NAME_LENGTH) {
    throw ApplicationFailure.nonRetryable(
      'companyName exceeds maximum length',
      'INVALID_INPUT'
    );
  }
  return companyName;
}

export async function collectUrlsForFetch(
  queries: string[],
  searchFn: (query: string, max: number) => Promise<string[]>,
  max: number = MAX_FETCHED_PAGES
): Promise<string[]> {
  const seen = new Set<string>();
  const selected: string[] = [];
  for (const q of queries) {
    const urls = await searchFn(q, MAX_RESULTS_PER_QUERY);
    for (const url of urls) {
      const key = canonicalizeUrl(url);
      if (seen.has(key)) continue;
      seen.add(key);
      selected.push(url);
      if (selected.length >= max) return selected;
    }
    if (selected.length >= max) return selected;
  }
  return selected;
}

export function isUsableFetchedSource(source: { text: string }): boolean {
  return source.text.trim().length > 0;
}


export function chunkSourceText(
  text: string,
  maxChars: number = 1000,
  overlapChars: number = 300
): string[] {
  if (text.trim().length === 0) return [];

  const effectiveMax = Math.max(1, Math.floor(maxChars));
  if (text.length <= effectiveMax) return [text];

  const cappedOverlap = Math.max(0, Math.floor(overlapChars));
  const effectiveOverlap = cappedOverlap >= effectiveMax
    ? 0
    : Math.min(cappedOverlap, Math.floor(effectiveMax / 2) - 1);

  const chunks: string[] = [];
  let cur = 0;
  while (cur < text.length) {
    const rawEnd = Math.min(cur + effectiveMax, text.length);
    let end = rawEnd;

    if (rawEnd < text.length && effectiveMax >= 2) {
      const minEnd = cur + Math.max(1, Math.floor(effectiveMax / 2));
      end = findPreferredBoundary(text, minEnd, rawEnd);
    }

    chunks.push(text.slice(cur, end));
    if (end >= text.length) break;

    const nextCur = end - effectiveOverlap;
    cur = nextCur > cur ? nextCur : cur + 1;
  }
  return chunks;
}

function findPreferredBoundary(text: string, minEnd: number, maxEnd: number): number {
  const paraIdx = text.lastIndexOf('\n\n', maxEnd);
  if (paraIdx >= minEnd && paraIdx + 2 <= maxEnd) return paraIdx + 2;

  for (let i = maxEnd - 1; i >= minEnd; i--) {
    const c = text[i];
    if ((c === '.' || c === '!' || c === '?') && i + 1 < text.length && /\s/.test(text[i + 1])) {
      return i + 1;
    }
  }

  for (let i = maxEnd - 1; i >= minEnd; i--) {
    if (/\s/.test(text[i])) return i + 1;
  }

  return maxEnd;
}

export interface SourceExtractionResult {
  claims: Claim[];
  chunksAttempted: number;
  chunksFailed: number;
}

export async function extractSourceChunked(
  source: FetchPageOutput,
  sourceId: string,
  callExtract: (input: { sourceId: string; source: FetchPageOutput }) => Promise<{ claims: Claim[] }>,
  shouldRethrow: (err: unknown) => boolean
): Promise<SourceExtractionResult> {
  const chunks = chunkSourceText(source.text);
  const seenClaimIds = new Set<string>();
  const claims: Claim[] = [];
  let chunksFailed = 0;

  for (const chunkText of chunks) {
    try {
      const out = await callExtract({
        sourceId,
        source: { ...source, text: chunkText },
      });
      for (const c of out.claims) {
        if (seenClaimIds.has(c.id)) continue;
        seenClaimIds.add(c.id);
        claims.push(c);
      }
    } catch (err) {
      if (shouldRethrow(err)) throw err;
      chunksFailed += 1;
    }
  }

  return { claims, chunksAttempted: chunks.length, chunksFailed };
}


// Phase 3.12.2: bounded synthesis input.
// Must stay <= the schema caps enforced in packages/ai/src/synthesis/synthesize.ts.
export const SYNTHESIS_MAX_CLAIMS_PER_BUNDLE = 200;
export const SYNTHESIS_MAX_TOTAL_CLAIMS = 500;
// Total-character budget for the synthesis prompt's claim section.
//
// Derived from the DOWNSTREAM verification prompt budget, not the
// synthesis prompt budget. After synthesis, verifyBrief() wraps each
// referenced claim in a ~200-char verification snippet. With Groq's
// 8k tokens-per-minute free-tier budget (≈32k chars) and the system +
// schema overhead of the verify call taking ~8k chars, the verify
// prompt can fit roughly 120 referenced claims.
//
// To keep total claims comfortably under that ceiling (with margin for
// retries and longer claim text), target ~70–80 referenced claims.
// At ~70 chars per claim in the synthesis input, that is ~5000 chars.
export const SYNTHESIS_MAX_TOTAL_CHARS = 5000;

/**
 * Deterministic, evidence-preserving selection of which claims to feed
 * into synthesis.
 *
 * Preserves the original Claim object (id, text, sourceIds) of every
 * retained claim. Never fabricates, never alters claim text, never
 * drops claims from verification — the caller keeps the full set for the
 * verifier and passes only the returned subset to synthesizeBrief.
 *
 * Bounds the synthesis prompt on TWO dimensions:
 *   1. Claim count (per-bundle cap + total cap)
 *   2. Total character length of the claim section
 *
 * Count bounds alone are insufficient: 500 short claims fit in the model
 * context while 500 long claims can exceed the provider's token budget.
 *
 * Policy: even-spaced sampling per source, then proportional shrinkage if
 * the character budget is exceeded.
 */
export function selectSynthesisBundles(
  bundles: ClaimBundle[],
  maxPerBundle: number = SYNTHESIS_MAX_CLAIMS_PER_BUNDLE,
  maxTotal: number = SYNTHESIS_MAX_TOTAL_CLAIMS,
  maxTotalChars: number = SYNTHESIS_MAX_TOTAL_CHARS
): ClaimBundle[] {
  if (bundles.length === 0) return [];
  const numBundles = bundles.length;
  const fairShare = Math.floor(maxTotal / numBundles);
  const capPerBundle = Math.max(1, Math.min(maxPerBundle, fairShare));

  function evenSpaced(b: ClaimBundle, cap: number): ClaimBundle {
    if (b.claims.length <= cap) {
      return { sourceId: b.sourceId, claims: b.claims };
    }
    const selected: Claim[] = [];
    for (let i = 0; i < cap; i++) {
      const idx = Math.floor((i * b.claims.length) / cap);
      selected.push(b.claims[idx]);
    }
    return { sourceId: b.sourceId, claims: selected };
  }

  // Estimate per-claim overhead: "  - id: <id>\n    text: <text>\n"
  function estimateChars(c: Claim): number {
    return c.id.length + c.text.length + 12;
  }

  const firstPass = bundles.map((b) => evenSpaced(b, capPerBundle));
  let totalChars = 0;
  for (const b of firstPass) {
    for (const c of b.claims) totalChars += estimateChars(c);
  }
  if (totalChars <= maxTotalChars) return firstPass;

  // Shrink proportionally to fit the character budget.
  const ratio = maxTotalChars / totalChars;
  const secondPass: ClaimBundle[] = [];
  for (let i = 0; i < bundles.length; i++) {
    const firstPassCount = firstPass[i].claims.length;
    const shrunkCap = Math.max(1, Math.floor(firstPassCount * ratio));
    secondPass.push(evenSpaced(bundles[i], shrunkCap));
  }
  return secondPass;
}
