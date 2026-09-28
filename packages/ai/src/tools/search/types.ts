import type { ToolExecutionContext } from '../types';

export interface WebSearchInput {
  query: string;
  maxResults?: number;
  language?: string;
}

/**
 * Named union of search provider identifiers.
 *
 * SEARCH-1 introduced the alias. SEARCH-2 widens the value set from
 * 'searxng' alone to 'searxng' | 'brave'. Future providers extend
 * this union. Consumers switch on this value; adding a member here is
 * additive.
 */
export type SearchProviderName = 'searxng' | 'brave';

export interface SearchResult {
  url: string;
  title: string;
  snippet: string;
  rank: number;
  provider: SearchProviderName;
  retrievedAt: string;
}

export interface WebSearchOutput {
  results: SearchResult[];
}

/**
 * Provider-neutral search boundary.
 *
 * A SearchProvider is the abstraction the worker's webSearchActivity
 * depends on. Its single method returns WebSearchOutput — no new shape
 * is introduced. Errors are thrown as ToolError from ../types, matching
 * the codes already classified by the activity.
 */
export interface SearchProvider {
  search(input: WebSearchInput, ctx: ToolExecutionContext): Promise<WebSearchOutput>;
}
