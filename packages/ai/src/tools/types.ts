import type { ZodSchema } from 'zod';

export interface ToolExecutionContext {
  organizationId: string;
  taskId: string;
}

export interface ToolDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ZodSchema<TInput>;
  execute(input: TInput, context: ToolExecutionContext): Promise<TOutput>;
}

export type ToolErrorCode =
  | 'INVALID_INPUT'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'EXECUTION_FAILED';

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly cause?: unknown;

  constructor(code: ToolErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.cause = cause;
  }
}

export type ToolRegistryErrorCode = 'DUPLICATE_TOOL' | 'UNKNOWN_TOOL';

export class ToolRegistryError extends Error {
  readonly code: ToolRegistryErrorCode;

  constructor(code: ToolRegistryErrorCode, message: string) {
    super(message);
    this.name = 'ToolRegistryError';
    this.code = code;
  }
}
