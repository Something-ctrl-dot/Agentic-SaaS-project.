import type { ToolDefinition, ToolExecutionContext } from '../types';
import { createWebSearchTool, type WebSearchToolConfig } from './webSearchTool';
import type { SearchProvider, WebSearchInput, WebSearchOutput } from './types';

/**
 * SEARCH-1: SearchProvider adapter for SearXNG.
 *
 * Thin wrapper over createWebSearchTool(). Behavior is byte-for-byte
 * identical to calling the tool's execute() method directly. This exists
 * only so the worker's webSearchActivity can depend on the provider-neutral
 * SearchProvider interface instead of a tool-specific execute() method.
 *
 * Errors propagate unchanged from the underlying tool: ToolError with
 * codes INVALID_INPUT | TIMEOUT | UNAVAILABLE | EXECUTION_FAILED.
 */
export class SearxngSearchProvider implements SearchProvider {
  private readonly tool: ToolDefinition<WebSearchInput, WebSearchOutput>;

  constructor(config: WebSearchToolConfig) {
    this.tool = createWebSearchTool(config);
  }

  async search(
    input: WebSearchInput,
    ctx: ToolExecutionContext
  ): Promise<WebSearchOutput> {
    return this.tool.execute(input, ctx);
  }
}
