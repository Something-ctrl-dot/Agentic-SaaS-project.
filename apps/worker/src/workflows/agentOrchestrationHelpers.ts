/**
 * V2-C: pure helpers for the deterministic Sam orchestration workflow.
 *
 * Everything in this file is a pure function of its inputs. No I/O, no
 * clocks, no randomness, no LLM calls. Safe to unit-test hermetically.
 */

import type { Claim } from '@agentic/ai';

export const MAX_COMPANIES = 20;
export const DEFAULT_COUNT = 10;
export const MAX_PROMPT_LENGTH = 1000;
export const MAX_LOCATIONS = 5;
export const MAX_CANDIDATE_NAME_LENGTH = 120;

/** Fixed deterministic stage list for V2-C. Sam cannot deviate from this order. */
export const SAM_STAGES = ['discovery', 'aria', 'leo', 'kai', 'maya'] as const;

/** Agents Sam is structurally permitted to invoke in V2-C. */
export const SAM_ALLOWED_AGENTS = ['sam', 'aria', 'leo', 'kai', 'maya'] as const;

export interface AgentIntent {
  count: number;
  locations: string[];
  industry: string | null;
  useCase: string | null;
  rawPrompt: string;
}

export interface DiscoveredCandidate {
  companyName: string;
  sourceUrl: string;
  sourceTitle: string;
}

export interface EvidenceItem {
  id: string;
  text: string;
}

const COUNT_RE = /\b(\d+)\b/;
const INDUSTRY_RE =
  /^\s*(?:find|get|show|list|identify|search for|discover)\s+\d*\s*(.+?)\s+(?:in\b|who\b|that\b|$)/i;
const LOCATIONS_RE =
  /\bin\s+([A-Za-z][A-Za-z\s,\-]+?)(?:\s+who\b|\s+that\b|$)/i;
const USE_CASE_RE =
  /\bwho\s+(?:could|can|might|may|would|want(?:s)?\s+to|need(?:s)?(?:\s+to)?)\s+(?:use|buy|deploy|adopt)?\s*([^.,]+?)(?:\.|$)/i;

/**
 * Deterministically extracts search intent from a natural-language prompt.
 * No LLM. No invented companies — this function produces only the SEARCH
 * INTENT (count, locations, industry, use case). Candidate companies are
 * produced later, from actual search results.
 */
export function parseAgentPrompt(raw: string): AgentIntent {
  const trimmed = (raw || '').trim().replace(/\.+\s*$/, '');
  if (!trimmed) {
    throw new Error('EMPTY_PROMPT');
  }
  if (trimmed.length > MAX_PROMPT_LENGTH) {
    throw new Error('PROMPT_TOO_LONG');
  }

  let count = DEFAULT_COUNT;
  const countMatch = trimmed.match(COUNT_RE);
  if (countMatch) {
    const n = parseInt(countMatch[1], 10);
    if (Number.isFinite(n) && n > 0) count = n;
  }
  if (count > MAX_COMPANIES) count = MAX_COMPANIES;

  let industry: string | null = null;
  const industryMatch = trimmed.match(INDUSTRY_RE);
  if (industryMatch) {
    const candidate = industryMatch[1].trim();
    if (candidate.length > 0 && candidate.length <= 120) industry = candidate;
  }

  let locations: string[] = [];
  const locMatch = trimmed.match(LOCATIONS_RE);
  if (locMatch) {
    locations = locMatch[1]
      .split(/\s*(?:,|\band\b|\bor\b)\s*/i)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 60)
      .slice(0, MAX_LOCATIONS);
  }

  let useCase: string | null = null;
  const useCaseMatch = trimmed.match(USE_CASE_RE);
  if (useCaseMatch) {
    const candidate = useCaseMatch[1].trim();
    if (candidate.length > 0 && candidate.length <= 120) useCase = candidate;
  }

  return { count, locations, industry, useCase, rawPrompt: trimmed };
}

/**
 * Builds deterministic search queries from the parsed intent. One query
 * per location, or a single query when no location is present.
 */
export function buildDiscoveryQueries(intent: AgentIntent): string[] {
  const queries: string[] = [];
  const industry = intent.industry || 'companies';
  const locations = intent.locations.length > 0 ? intent.locations : [null];

  for (const loc of locations) {
    const parts: string[] = [industry];
    if (loc) parts.push('in ' + loc);
    if (intent.useCase) parts.push(intent.useCase);
    queries.push(parts.join(' '));
  }

  return queries;
}

/** Per-company research queries. Deterministic 3-query pattern. */
export function buildAriaQueriesForCompany(companyName: string): string[] {
  return [
    companyName + ' official site',
    companyName + ' products OR services',
    companyName + ' news',
  ];
}

/**
 * Normalizes a raw search result into a candidate company identity.
 * Prefers the leading clause of the title; falls back to the registered
 * domain. Returns null when neither yields a usable name.
 */
export function candidateFromSearchResult(r: {
  url: string;
  title: string;
}): DiscoveredCandidate | null {
  const title = (r.title || '').trim();
  const url = (r.url || '').trim();
  if (!url) return null;

  if (title.length >= 2 && title.length <= MAX_CANDIDATE_NAME_LENGTH) {
    const primary = title.split(/\s+[-|—–·]\s+/)[0].trim();
    if (primary.length >= 2 && primary.length <= MAX_CANDIDATE_NAME_LENGTH) {
      return { companyName: primary, sourceUrl: url, sourceTitle: title };
    }
  }

  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./i, '');
    const first = host.split('.')[0];
    if (first && first.length >= 2) {
      return { companyName: first, sourceUrl: url, sourceTitle: title };
    }
  } catch {
    /* fall through */
  }

  return null;
}

/**
 * Case-insensitive deduplication by normalized company name.
 * Preserves first-seen order. Hard-limits to `limit` entries.
 */
export function dedupeAndLimitCandidates(
  candidates: DiscoveredCandidate[],
  limit: number
): DiscoveredCandidate[] {
  const seen = new Set<string>();
  const result: DiscoveredCandidate[] = [];
  for (const c of candidates) {
    const key = c.companyName.toLowerCase().trim();
    if (key.length === 0) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(c);
    if (result.length >= limit) break;
  }
  return result;
}

/** Maps extracted claims to Leo's evidence shape. Order preserved. */
export function buildEvidenceFromClaims(claims: Claim[]): EvidenceItem[] {
  return claims.map((c) => ({ id: c.id, text: c.text }));
}

/** Extracts a normalized domain from a URL. Returns null on parse failure. */
export function extractDomain(url: string): string | null {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./i, '');
  } catch {
    return null;
  }
}


/**
 * V2-D: builds a deterministic query string for Kai's retrieval step.
 * Uses company name + Leo rationale, bounded to MAX_QUERY_CHARS. No LLM.
 */
export const PRODUCT_FIT_MAX_QUERY_CHARS = 1500;

export function buildProductFitQuery(
  companyName: string,
  leadRationale: string | null | undefined
): string {
  const parts: string[] = [];
  if (companyName) parts.push(companyName.trim());
  if (leadRationale && leadRationale.trim().length > 0) {
    parts.push(leadRationale.trim());
  }
  const joined = parts.join(' | ');
  return joined.length > PRODUCT_FIT_MAX_QUERY_CHARS
    ? joined.slice(0, PRODUCT_FIT_MAX_QUERY_CHARS)
    : joined;
}
