import type { ZodSchema } from 'zod';

export interface LLMRequest {
  systemPrompt?: string;
  prompt: string;
  schema?: ZodSchema;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface LLMResponse {
  text: string;
  parsed?: unknown;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  latencyMs: number;
}

export interface LLMProvider {
  readonly name: string;
  generate(request: LLMRequest): Promise<LLMResponse>;
}

export type LLMErrorCode =
  | 'TIMEOUT'
  | 'NETWORK'
  | 'HTTP'
  | 'INVALID_RESPONSE'
  | 'INVALID_JSON'
  | 'SCHEMA_VALIDATION'
  | 'INPUT_TOO_LARGE'
  | 'BUDGET_EXCEEDED';

export class LLMProviderError extends Error {
  readonly code: LLMErrorCode;
  readonly cause?: unknown;
  readonly retryAfterMs?: number;

  constructor(
    code: LLMErrorCode,
    message: string,
    cause?: unknown,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'LLMProviderError';
    this.code = code;
    this.cause = cause;
    this.retryAfterMs = retryAfterMs;
  }
}
