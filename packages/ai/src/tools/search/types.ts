import type { ToolExecutionContext } from '../types';

export interface WebSearchInput {
  query: string;
  maxResults?: number;
  language?: string;
}

/**
 * SEARCH-1: named union of search provider identifiers.
 *
 * Currently only 'searxng' is implemented. Future providers (Brave Search
 * API is the approved next candidate) extend this union. The literal is
 * widened here once so that adding a provider later does not require
 * touching this file or any consumer.
 */
export type SearchProviderName = 'searxng';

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
 * SEARCH-1: provider-neutral search boundary.
 *
 * A SearchProvider is the abstraction the worker's webSearchActivity
 * depends on. Its single method returns the existing WebSearchOutput
 * type — no new shape is introduced. Errors are thrown as ToolError
 * from ../types, matching the codes already classified by the activity.
 *
 * SearXNG is the first implementation (SearxngSearchProvider). The
 * interface is deliberately narrow: one method, one input, one output.
 */
export interface SearchProvider {
  search(input: WebSearchInput, ctx: ToolExecutionContext): Promise<WebSearchOutput>;
}
