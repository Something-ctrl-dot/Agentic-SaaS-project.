import type { ZodSchema } from 'zod';
import {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMProviderError,
} from './types';

export interface OllamaProviderConfig {
  baseUrl?: string;
  defaultModel?: string;
  defaultTimeoutMs?: number;
  maxPromptChars?: number;
  maxOutputTokens?: number;
}

interface OllamaApiResponse {
  model: string;
  response: string;
  done: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

const DEFAULT_BASE_URL = 'http://localhost:11434';
const DEFAULT_MODEL = 'llama3.2:3b';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_PROMPT_CHARS = 40_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 2_000;

export class OllamaProvider implements LLMProvider {
  readonly name = 'ollama';
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxPromptChars: number;
  private readonly maxOutputTokens: number;

  constructor(config: OllamaProviderConfig = {}) {
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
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

    const body: Record<string, unknown> = {
      model: this.defaultModel,
      prompt: request.prompt,
      stream: false,
    };
    if (request.systemPrompt) body.system = request.systemPrompt;
    if (request.schema) body.format = 'json';

    const options: Record<string, unknown> = {};
    if (request.temperature !== undefined) options.temperature = request.temperature;
    options.num_predict = request.maxTokens ?? this.maxOutputTokens;
    body.options = options;

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === 'AbortError') {
        throw new LLMProviderError('TIMEOUT', `Ollama request timed out after ${timeoutMs}ms`, err);
      }
      throw new LLMProviderError('NETWORK', `Failed to reach Ollama at ${this.baseUrl}`, err);
    }
    clearTimeout(timer);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LLMProviderError('HTTP', `Ollama returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    let json: OllamaApiResponse;
    try {
      json = (await res.json()) as OllamaApiResponse;
    } catch (err) {
      throw new LLMProviderError('INVALID_RESPONSE', 'Ollama response was not valid JSON', err);
    }

    if (typeof json.response !== 'string') {
      throw new LLMProviderError('INVALID_RESPONSE', 'Ollama response missing `response` field');
    }

    const latencyMs = Date.now() - start;

    if (!request.schema) {
      const pt = json.prompt_eval_count;
      const ct = json.eval_count;
      return {
        text: json.response,
        model: json.model,
        promptTokens: pt,
        completionTokens: ct,
        totalTokens: pt !== undefined && ct !== undefined ? pt + ct : undefined,
        latencyMs,
      };
    }

    const schema: ZodSchema = request.schema;

    let parsedUnknown: unknown;
    try {
      parsedUnknown = JSON.parse(json.response);
    } catch (err) {
      if (allowRetryOnSchemaFailure) return this.attempt(request, false);
      throw new LLMProviderError('INVALID_JSON', 'Ollama returned invalid JSON', err);
    }

    const validated = schema.safeParse(parsedUnknown);
    if (!validated.success) {
      if (allowRetryOnSchemaFailure) return this.attempt(request, false);
      throw new LLMProviderError(
        'SCHEMA_VALIDATION',
        `Ollama response did not match schema: ${validated.error.message}`
      );
    }

    const pt2 = json.prompt_eval_count;
    const ct2 = json.eval_count;
    return {
      text: json.response,
      parsed: validated.data,
      model: json.model,
      promptTokens: pt2,
      completionTokens: ct2,
      totalTokens: pt2 !== undefined && ct2 !== undefined ? pt2 + ct2 : undefined,
      latencyMs,
    };
  }
}
