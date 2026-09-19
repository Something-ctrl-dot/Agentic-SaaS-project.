import { ToolError } from '../types';

export interface SearXNGClientConfig {
  baseUrl: string;
  timeoutMs?: number;
  defaultLanguage?: string;
}

interface SearXNGRawResponse {
  query?: string;
  results?: Array<{
    url?: string;
    title?: string;
    content?: string;
    engine?: string;
    engines?: string[];
  }>;
  unresponsive_engines?: Array<[string, string]>;
}

export interface SearXNGRawResult {
  url: string;
  title: string;
  content: string;
  engine?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LANGUAGE = 'en';

export class SearXNGClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly defaultLanguage: string;

  constructor(config: SearXNGClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultLanguage = config.defaultLanguage ?? DEFAULT_LANGUAGE;
  }

  async search(query: string, maxResults: number, language?: string): Promise<SearXNGRawResult[]> {
    const params = new URLSearchParams({
      q: query,
      format: 'json',
      language: language ?? this.defaultLanguage,
    });

    const url = `${this.baseUrl}/search?${params.toString()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ToolError('TIMEOUT', `SearXNG request timed out after ${this.timeoutMs}ms`, err);
      }
      throw new ToolError('UNAVAILABLE', `Failed to reach SearXNG at ${this.baseUrl}`, err);
    }
    clearTimeout(timer);

    if (!res.ok) {
      throw new ToolError('UNAVAILABLE', `SearXNG returned HTTP ${res.status}`);
    }

    let json: SearXNGRawResponse;
    try {
      json = (await res.json()) as SearXNGRawResponse;
    } catch (err) {
      throw new ToolError('EXECUTION_FAILED', 'SearXNG response was not valid JSON', err);
    }

    const rawResults = Array.isArray(json.results) ? json.results : [];

    const normalized: SearXNGRawResult[] = [];
    for (const r of rawResults) {
      if (!r.url || typeof r.url !== 'string') continue;
      normalized.push({
        url: r.url,
        title: typeof r.title === 'string' ? r.title : '',
        content: typeof r.content === 'string' ? r.content : '',
        engine: typeof r.engine === 'string' ? r.engine : undefined,
      });
      if (normalized.length >= maxResults * 2) break;
    }

    return normalized;
  }
}
