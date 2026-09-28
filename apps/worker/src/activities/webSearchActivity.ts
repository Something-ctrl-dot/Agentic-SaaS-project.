import { ToolError, type WebSearchOutput } from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';
import { getSearchProvider } from '../ai/search';

/**
 * Temporal Activity: run a web search via the selected SearchProvider.
 *
 * SEARCH-1: the activity is now provider-neutral. The actual search
 * backend is chosen by SEARCH_PROVIDER (see apps/worker/src/ai/search.ts)
 * and memoized per worker process. Provider selection and env validation
 * moved out of this file into selectSearchProvider.
 *
 * Retry semantics (unchanged):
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

export async function webSearchActivity(
  input: WebSearchActivityInput
): Promise<WebSearchOutput> {
  try {
    return await getSearchProvider().search(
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
