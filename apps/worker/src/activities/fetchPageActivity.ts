import { createHash } from 'node:crypto';
import {
  createFetchPageTool,
  ToolError,
  type FetchPageOutput,
} from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';

/**
 * Temporal Activity: fetch a page via the existing FetchPageTool.
 *
 * Preserves Phase 3.4 SSRF protections and browser-pool semantics.
 * Source ID is deterministic:
 *   src-<sha256(finalUrl + "::" + contentHash).slice(0,24)>
 *
 * The tool (and therefore the BrowserPool) is process-scoped and reused
 * across calls, matching Phase 3.4 design.
 *
 * Retry semantics:
 *   - INVALID_INPUT     -> non-retryable (bad / blocked URL)
 *   - TIMEOUT           -> retryable
 *   - UNAVAILABLE       -> retryable
 *   - EXECUTION_FAILED  -> retryable
 */
export interface FetchPageActivityInput {
  url: string;
  organizationId: string;
  taskId: string;
}

export interface FetchPageActivityOutput {
  sourceId: string;
  source: FetchPageOutput;
}

let cachedTool: ReturnType<typeof createFetchPageTool> | null = null;

function getTool(): ReturnType<typeof createFetchPageTool> {
  if (!cachedTool) {
    cachedTool = createFetchPageTool();
  }
  return cachedTool;
}

export function deriveSourceId(
  finalUrl: string,
  contentHash: string
): string {
  return (
    'src-' +
    createHash('sha256')
      .update(finalUrl + '::' + contentHash)
      .digest('hex')
      .slice(0, 24)
  );
}

export async function fetchPageActivity(
  input: FetchPageActivityInput
): Promise<FetchPageActivityOutput> {
  try {
    const source = await getTool().execute(
      { url: input.url },
      { organizationId: input.organizationId, taskId: input.taskId }
    );
    const sourceId = deriveSourceId(source.finalUrl, source.contentHash);
    return { sourceId, source };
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
