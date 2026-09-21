import {
  createWebSearchTool,
  ToolError,
  type WebSearchOutput,
} from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';

/**
 * Temporal Activity: run a web search via the existing WebSearchTool.
 *
 * Thin wrapper — all search logic, deduplication, and URL validation live
 * in @agentic/ai. This Activity only:
 *   - reads SearXNG env config (matching apps/worker/src/ai/client.ts)
 *   - caches a process-scoped tool instance
 *   - classifies ToolError into retryable / non-retryable
 *
 * Retry semantics:
 *   - INVALID_INPUT     -> non-retryable (bad query)
 *   - TIMEOUT           -> retryable
 *   - UNAVAILABLE       -> retryable
 *   - EXECUTION_FAILED  -> retryable
 */
export interface WebSearchActivityInput {
  query: string;
  maxResults?: number;
  language?: string;
  organizationId: string;
  taskId: string;
}

let cachedTool: ReturnType<typeof createWebSearchTool> | null = null;

function getTool(): ReturnType<typeof createWebSearchTool> {
  if (!cachedTool) {
    const baseUrl = process.env.SEARXNG_URL;
    if (!baseUrl) {
      throw new ApplicationFailure(
        'SEARXNG_URL is not configured',
        'ToolError.CONFIG',
        true
      );
    }
    const timeoutMs = process.env.SEARXNG_TIMEOUT_MS
      ? Number(process.env.SEARXNG_TIMEOUT_MS)
      : undefined;
    cachedTool = createWebSearchTool({ baseUrl, timeoutMs });
  }
  return cachedTool;
}

export async function webSearchActivity(
  input: WebSearchActivityInput
): Promise<WebSearchOutput> {
  try {
    return await getTool().execute(
      {
        query: input.query,
        maxResults: input.maxResults,
        language: input.language,
      },
      { organizationId: input.organizationId, taskId: input.taskId }
    );
  } catch (err) {
    if (err instanceof ToolError) {
      const nonRetryable = err.code === 'INVALID_INPUT';
      throw new ApplicationFailure(
        err.message,
        'ToolError.' + err.code,
        nonRetryable
      );
    }
    throw err;
  }
}
