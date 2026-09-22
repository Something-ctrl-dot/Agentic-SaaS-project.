import type { ZodSchema } from 'zod';
import {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMProviderError,
} from './types';

export interface OpenAIProviderConfig {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  defaultTimeoutMs?: number;
  maxPromptChars?: number;
  maxOutputTokens?: number;
}

interface OpenAIChatResponse {
  model?: string;
  choices?: Array<{
    message?: { content?: string };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_PROMPT_CHARS = 200_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 2000;

/**
 * OpenAI-compatible chat-completions provider.
 *
 * Implements the existing LLMProvider interface so downstream code
 * (extractClaims, synthesizeBrief, verifyBrief) is provider-agnostic.
 *
 * Transport: POST {baseUrl}/chat/completions with
 *   response_format: { type: 'json_object' } when a Zod schema is passed.
 *
 * Error taxonomy mirrors OllamaProvider:
 *   TIMEOUT            — abort fired
 *   NETWORK            — fetch threw a non-abort error
 *   HTTP               — non-2xx response
 *   INVALID_RESPONSE   — body missing choices[0].message.content
 *   INVALID_JSON       — content is not parseable as JSON (after internal retry)
 *   SCHEMA_VALIDATION  — parsed JSON fails the caller's Zod schema (after internal retry)
 *   INPUT_TOO_LARGE    — prompt exceeds configured limit
 *
 * Behavior mirrors OllamaProvider: on schema/JSON failure, one internal
 * retry is attempted before throwing. Downstream Temporal retry policy
 * still applies to the thrown error.
 *
 * Credential handling: apiKey is stored in a private field, sent only in
 * the Authorization header, and never included in any thrown Error message
 * or logged.
 */
export class OpenAIProvider implements LLMProvider {
  readonly name = 'openai';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxPromptChars: number;
  private readonly maxOutputTokens: number;

  constructor(config: OpenAIProviderConfig) {
    if (!config.apiKey || config.apiKey.length === 0) {
      // Deliberately does not reference the missing value in the message.
      throw new LLMProviderError(
        'INVALID_RESPONSE',
        'OpenAI provider requires a non-empty API key'
      );
    }
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.defaultModel = config.defaultModel ?? DEFAULT_MODEL;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPromptChars = config.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
    this.maxOutputTokens = config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  }

  async generate(request: LLMRequest): Promise<LLMResponse> {
    if (request.prompt.length > this.maxPromptChars) {
      throw new LLMProviderError(
        'INPUT_TOO_LARGE',
        `Prompt length ${request.prompt.length} exceeds limit ${this.maxPromptChars}`
      );
    }
    return this.attempt(request, true);
  }

  private async attempt(
    request: LLMRequest,
    allowRetryOnSchemaFailure: boolean
  ): Promise<LLMResponse> {
    const start = Date.now();
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    messages.push({ role: 'user', content: request.prompt });

    const body: Record<string, unknown> = {
      model: this.defaultModel,
      messages,
      stream: false,
    };
    if (request.schema) body.response_format = { type: 'json_object' };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    body.max_tokens = request.maxTokens ?? this.maxOutputTokens;

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === 'AbortError') {
        throw new LLMProviderError(
          'TIMEOUT',
          `OpenAI request timed out after ${timeoutMs}ms`,
          err
        );
      }
      throw new LLMProviderError(
        'NETWORK',
        `Failed to reach OpenAI at ${this.baseUrl}`,
        err
      );
    }
    clearTimeout(timer);

    if (!res.ok) {
      // Do not surface the Authorization header. Truncate the upstream body.
      const text = await res.text().catch(() => '');
      if (res.status === 429) {
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterSeconds = retryAfterHeader
          ? Number.parseInt(retryAfterHeader, 10)
          : NaN;
        const retryAfterMs = Number.isFinite(retryAfterSeconds)
          ? Math.min(60000, Math.max(5000, retryAfterSeconds * 1000))
          : undefined;
        throw new LLMProviderError(
          'HTTP',
          `OpenAI returned HTTP ${res.status}: ${text.slice(0, 200)}`,
          undefined,
          retryAfterMs
        );
      }
      throw new LLMProviderError(
        'HTTP',
        `OpenAI returned HTTP ${res.status}: ${text.slice(0, 200)}`
      );
    }

    let json: OpenAIChatResponse;
    try {
      json = (await res.json()) as OpenAIChatResponse;
    } catch (err) {
      throw new LLMProviderError(
        'INVALID_RESPONSE',
        'OpenAI response was not valid JSON',
        err
      );
    }

    const content =
      json.choices && json.choices[0] && json.choices[0].message
        ? json.choices[0].message.content
        : undefined;

    if (typeof content !== 'string') {
      throw new LLMProviderError(
        'INVALID_RESPONSE',
        'OpenAI response missing choices[0].message.content'
      );
    }

    const latencyMs = Date.now() - start;
    const model = json.model ?? this.defaultModel;

    if (!request.schema) {
      const p1 = json.usage?.prompt_tokens;
      const c1 = json.usage?.completion_tokens;
      return {
        text: content,
        model,
        promptTokens: p1,
        completionTokens: c1,
        totalTokens: p1 !== undefined && c1 !== undefined ? p1 + c1 : undefined,
        latencyMs,
      };
    }

    const schema: ZodSchema = request.schema;

    let parsedUnknown: unknown;
    try {
      parsedUnknown = JSON.parse(content);
    } catch (err) {
      if (allowRetryOnSchemaFailure) return this.attempt(request, false);
      throw new LLMProviderError(
        'INVALID_JSON',
        'OpenAI returned content that was not valid JSON',
        err
      );
    }

    const validated = schema.safeParse(parsedUnknown);
    if (!validated.success) {
      if (allowRetryOnSchemaFailure) return this.attempt(request, false);
      throw new LLMProviderError(
        'SCHEMA_VALIDATION',
        `OpenAI response did not match schema: ${validated.error.message}`
      );
    }

    const p2 = json.usage?.prompt_tokens;
    const c2 = json.usage?.completion_tokens;
    return {
      text: content,
      parsed: validated.data,
      model,
      promptTokens: p2,
      completionTokens: c2,
      totalTokens: p2 !== undefined && c2 !== undefined ? p2 + c2 : undefined,
      latencyMs,
    };
  }
}
