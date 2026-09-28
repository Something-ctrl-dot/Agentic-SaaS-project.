import { ApplicationFailure } from '@temporalio/common';
import {
  SearxngSearchProvider,
  BraveSearchProvider,
  type SearchProvider,
} from '@agentic/ai';

/**
 * SEARCH-1 / SEARCH-2: runtime search provider selection.
 *
 * SEARCH_PROVIDER environment variable selects the backend:
 *   - "searxng" (default): local SearXNG instance.
 *   - "brave": Brave Search API.
 *
 * Missing SEARCH_PROVIDER preserves backward compatibility and defaults to
 * "searxng". An explicitly requested but unsupported provider fails fast
 * with a non-retryable ApplicationFailure — it does NOT silently fall back.
 *
 * The selector is a pure function of the supplied env map so it can be
 * unit-tested without touching process.env or constructing real network
 * clients. getSearchProvider() applies the same function to process.env
 * and memoizes the result for the worker process.
 *
 * Mirrors apps/worker/src/ai/client.ts (selectLLMProvider).
 */
export interface SearchProviderEnv {
  SEARCH_PROVIDER?: string;
  SEARXNG_URL?: string;
  SEARXNG_TIMEOUT_MS?: string;
  BRAVE_SEARCH_API_KEY?: string;
  BRAVE_SEARCH_TIMEOUT_MS?: string;
  BRAVE_SEARCH_BASE_URL?: string;
}

function num(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function selectSearchProvider(env: SearchProviderEnv): SearchProvider {
  const raw = env.SEARCH_PROVIDER;
  const name = (raw === undefined || raw === '' ? 'searxng' : raw).trim().toLowerCase();

  if (name === 'searxng') {
    if (!env.SEARXNG_URL || env.SEARXNG_URL.length === 0) {
      // Preserve the exact failure type the pre-SEARCH-1 activity emitted
      // for this case, so any existing observability or regression
      // assertion on 'ToolError.CONFIG' continues to match.
      throw ApplicationFailure.nonRetryable(
        'SEARXNG_URL is not configured',
        'ToolError.CONFIG'
      );
    }
    return new SearxngSearchProvider({
      baseUrl: env.SEARXNG_URL,
      timeoutMs: num(env.SEARXNG_TIMEOUT_MS),
    });
  }

  if (name === 'brave') {
    const apiKey = env.BRAVE_SEARCH_API_KEY;
    if (!apiKey || apiKey.length === 0) {
      throw ApplicationFailure.nonRetryable(
        'BRAVE_SEARCH_API_KEY is not configured',
        'SEARCH_CONFIG_INVALID'
      );
    }
    return new BraveSearchProvider({
      apiKey,
      baseUrl: env.BRAVE_SEARCH_BASE_URL,
      timeoutMs: num(env.BRAVE_SEARCH_TIMEOUT_MS),
    });
  }

  throw ApplicationFailure.nonRetryable(
    `Unsupported SEARCH_PROVIDER: "${raw}". Supported: searxng, brave.`,
    'SEARCH_CONFIG_INVALID'
  );
}

let provider: SearchProvider | null = null;

export function getSearchProvider(): SearchProvider {
  if (!provider) {
    provider = selectSearchProvider(process.env as SearchProviderEnv);
  }
  return provider;
}
