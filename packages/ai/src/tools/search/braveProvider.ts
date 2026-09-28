import type { ToolExecutionContext } from '../types';
import { ToolError } from '../types';
import type { SearchProvider, WebSearchInput, WebSearchOutput, SearchResult } from './types';

/**
 * SEARCH-2: SearchProvider adapter for Brave Search API.
 *
 * Calls GET https://api.search.brave.com/res/v1/web/search with the
 * X-Subscription-Token header, normalizes the response into the existing
 * WebSearchOutput shape, and maps HTTP/network failures into the
 * existing ToolError taxonomy.
 *
 * Vendor-specific response shapes are declared locally and never
 * exported. Downstream consumers (workflow, activity, evaluator) see
 * only SearchResult and WebSearchOutput.
 *
 * The API key is never placed in the request URL, query string, logs,
 * or error messages.
 */
export interface BraveSearchProviderConfig {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_BASE_URL = 'https://api.search.brave.com/res/v1';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESULTS = 5;

// ---------------------------------------------------------------------------
// Private vendor types (never exported)
// ---------------------------------------------------------------------------

interface BraveRawResult {
  url?: unknown;
  title?: unknown;
  description?: unknown;
}

interface BraveRawResponse {
  web?: {
    results?: unknown;
  };
}

// ---------------------------------------------------------------------------
// Local URL helpers — identical behavior to webSearchTool.ts.
// webSearchTool.ts keeps these private; SEARCH-2 duplicates the behavior
// locally rather than exporting from an existing working file.
// ---------------------------------------------------------------------------

function isValidHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function canonicalKey(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return url;
  }
}

export class BraveSearchProvider implements SearchProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: BraveSearchProviderConfig) {
    if (!config.apiKey || config.apiKey.length === 0) {
      // Defensive: the selector enforces this before construction.
      // Never include the key in the message.
      throw new Error('BraveSearchProvider requires a non-empty apiKey');
    }
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async search(
    input: WebSearchInput,
    _ctx: ToolExecutionContext
  ): Promise<WebSearchOutput> {
    const count = input.maxResults ?? DEFAULT_MAX_RESULTS;

    const params = new URLSearchParams();
    params.set('q', input.query);
    params.set('count', String(count));
    if (input.language) params.set('search_lang', input.language);
    // country is deliberately omitted — WebSearchInput does not expose it.

    const url = `${this.baseUrl}/web/search?${params.toString()}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Subscription-Token': this.apiKey,
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ToolError(
          'TIMEOUT',
          `Brave search request timed out after ${this.timeoutMs}ms`
        );
      }
      throw new ToolError('UNAVAILABLE', 'Failed to reach Brave Search API', err);
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const status = res.status;
      if (status === 429 || status >= 500) {
        throw new ToolError(
          'UNAVAILABLE',
          `Brave Search API returned HTTP ${status}`
        );
      }
      if (status >= 400 && status < 500) {
        throw new ToolError(
          'INVALID_INPUT',
          `Brave Search API returned HTTP ${status}`
        );
      }
      throw new ToolError(
        'UNAVAILABLE',
        `Brave Search API returned HTTP ${status}`
      );
    }

    let json: unknown;
    try {
      json = await res.json();
    } catch (err) {
      throw new ToolError(
        'EXECUTION_FAILED',
        'Brave Search API response was not valid JSON',
        err
      );
    }

    if (!json || typeof json !== 'object') {
      throw new ToolError(
        'EXECUTION_FAILED',
        'Brave Search API response was not an object'
      );
    }

    const envelope = json as BraveRawResponse;

    if (!envelope.web || typeof envelope.web !== 'object') {
      throw new ToolError(
        'EXECUTION_FAILED',
        'Brave Search API response missing "web" object'
      );
    }

    if (!Array.isArray(envelope.web.results)) {
      throw new ToolError(
        'EXECUTION_FAILED',
        'Brave Search API response "web.results" is not an array'
      );
    }

    const rawResults = envelope.web.results as BraveRawResult[];
    const seen = new Set<string>();
    const results: SearchResult[] = [];
    const retrievedAt = new Date().toISOString();

    for (const item of rawResults) {
      if (!item || typeof item !== 'object') {
        throw new ToolError(
          'EXECUTION_FAILED',
          'Brave Search API response contained a non-object result'
        );
      }
      if (typeof item.url !== 'string' || item.url.length === 0) {
        throw new ToolError(
          'EXECUTION_FAILED',
          'Brave Search API response result missing required "url"'
        );
      }
      // Malformed or non-HTTP(S) URL: never silently discarded.
      // The vendor response is treated as invalid data, not a partial
      // success. Raw URL text is not echoed into the error message to
      // avoid surfacing arbitrary vendor-controlled content.
      if (!isValidHttpUrl(item.url)) {
        throw new ToolError(
          'EXECUTION_FAILED',
          'Brave Search API response result contained an invalid URL'
        );
      }

      const key = canonicalKey(item.url);
      if (seen.has(key)) continue; // duplicate of an already-accepted valid URL
      seen.add(key);

      results.push({
        url: item.url,
        title: typeof item.title === 'string' ? item.title : '',
        snippet: typeof item.description === 'string' ? item.description : '',
        rank: results.length + 1,
        provider: 'brave',
        retrievedAt,
      });

      if (results.length >= count) break;
    }

    return { results };
  }
}
