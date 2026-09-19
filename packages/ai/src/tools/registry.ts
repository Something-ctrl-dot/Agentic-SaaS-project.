import type { ToolDefinition } from './types';
import { ToolRegistryError } from './types';

/**
 * Metadata/lookup registry for tool definitions.
 *
 * The registry does NOT execute tools. Execution belongs in Temporal Activities,
 * which will look up the tool via `get(name)`, validate input via
 * `tool.inputSchema.parse(...)`, and then call `tool.execute(...)`.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<unknown, unknown>>();

  register<TInput, TOutput>(tool: ToolDefinition<TInput, TOutput>): void {
    if (this.tools.has(tool.name)) {
      throw new ToolRegistryError(
        'DUPLICATE_TOOL',
        `Tool already registered: ${tool.name}`
      );
    }
    this.tools.set(
      tool.name,
      tool as unknown as ToolDefinition<unknown, unknown>
    );
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): ToolDefinition<unknown, unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolRegistryError('UNKNOWN_TOOL', `Unknown tool: ${name}`);
    }
    return tool;
  }

  list(): ReadonlyArray<ToolDefinition<unknown, unknown>> {
    return Object.freeze(Array.from(this.tools.values()));
  }
}
