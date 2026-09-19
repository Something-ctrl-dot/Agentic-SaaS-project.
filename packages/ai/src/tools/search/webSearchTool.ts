import { z } from 'zod';
import type { ToolDefinition, ToolExecutionContext } from '../types';
import { SearXNGClient, SearXNGClientConfig } from './searxngClient';
import type { SearchResult, WebSearchInput, WebSearchOutput } from './types';

export const webSearchInputSchema = z.object({
  query: z
    .string()
    .transform((v) => v.trim())
    .pipe(z.string().min(1, 'query must not be empty').max(500, 'query must be at most 500 characters')),
  maxResults: z.number().int().min(1).max(10).optional(),
  language: z.string().min(2).max(10).optional(),
});

export interface WebSearchToolConfig extends SearXNGClientConfig {
  defaultMaxResults?: number;
}

const DEFAULT_MAX_RESULTS = 5;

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

export function createWebSearchTool(config: WebSearchToolConfig): ToolDefinition<WebSearchInput, WebSearchOutput> {
  const client = new SearXNGClient(config);
  const defaultMaxResults = config.defaultMaxResults ?? DEFAULT_MAX_RESULTS;

  return {
    name: 'webSearch',
    description:
      'Search the web for a query and return a bounded list of results with URL, title, and snippet.',
    inputSchema: webSearchInputSchema,

    async execute(input: WebSearchInput, _context: ToolExecutionContext): Promise<WebSearchOutput> {
      const maxResults = input.maxResults ?? defaultMaxResults;

      const raw = await client.search(input.query, maxResults, input.language);

      const seen = new Set<string>();
      const results: SearchResult[] = [];
      const retrievedAt = new Date().toISOString();

      for (const r of raw) {
        if (!isValidHttpUrl(r.url)) continue;
        const key = canonicalKey(r.url);
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          url: r.url,
          title: r.title,
          snippet: r.content,
          rank: results.length + 1,
          provider: 'searxng',
          retrievedAt,
        });
        if (results.length >= maxResults) break;
      }

      return { results };
    },
  };
}
