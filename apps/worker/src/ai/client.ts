import { ApplicationFailure } from '@temporalio/common';
import {
  LLMProvider,
  OllamaProvider,
  OpenAIProvider,
} from '@agentic/ai';
import { UsageRecordingProvider } from './usageProvider';

/**
 * Runtime LLM provider selection.
 *
 * LLM_PROVIDER environment variable selects the backend:
 *   - "ollama" (default): local Ollama. Existing behavior is unchanged.
 *   - "openai": OpenAI-compatible hosted inference (chat completions).
 *
 * Missing LLM_PROVIDER preserves backward compatibility and defaults to
 * "ollama". An explicitly requested but unsupported provider fails fast
 * with a non-retryable ApplicationFailure — it does NOT silently fall
 * back to Ollama.
 *
 * The selector is a pure function of the supplied env map so it can be
 * unit-tested without touching process.env or constructing real network
 * clients. getLLMProvider() applies the same function to process.env
 * and memoizes the result for the worker process.
 */
export interface ProviderEnv {
  LLM_PROVIDER?: string;
  OLLAMA_URL?: string;
  OLLAMA_DEFAULT_MODEL?: string;
  OLLAMA_TIMEOUT_MS?: string;
  LLM_MAX_PROMPT_CHARS?: string;
  LLM_MAX_OUTPUT_TOKENS?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_TIMEOUT_MS?: string;
}

function num(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function selectLLMProvider(env: ProviderEnv): LLMProvider {
  const raw = env.LLM_PROVIDER;
  const name = (raw === undefined || raw === '' ? 'ollama' : raw).trim().toLowerCase();

  if (name === 'ollama') {
    return new OllamaProvider({
      baseUrl: env.OLLAMA_URL,
      defaultModel: env.OLLAMA_DEFAULT_MODEL,
      defaultTimeoutMs: num(env.OLLAMA_TIMEOUT_MS),
      maxPromptChars: num(env.LLM_MAX_PROMPT_CHARS),
      maxOutputTokens: num(env.LLM_MAX_OUTPUT_TOKENS),
    });
  }

  if (name === 'openai') {
    const apiKey = env.OPENAI_API_KEY;
    if (!apiKey || apiKey.length === 0) {
      throw ApplicationFailure.nonRetryable(
        'LLM_PROVIDER=openai requires OPENAI_API_KEY to be set',
        'LLM_CONFIG_INVALID'
      );
    }
    return new OpenAIProvider({
      apiKey,
      baseUrl: env.OPENAI_BASE_URL,
      defaultModel: env.OPENAI_MODEL,
      defaultTimeoutMs: num(env.OPENAI_TIMEOUT_MS),
      maxPromptChars: num(env.LLM_MAX_PROMPT_CHARS),
      maxOutputTokens: num(env.LLM_MAX_OUTPUT_TOKENS),
    });
  }

  throw ApplicationFailure.nonRetryable(
    `Unsupported LLM_PROVIDER: "${raw}". Supported: ollama, openai.`,
    'LLM_CONFIG_INVALID'
  );
}

let provider: LLMProvider | null = null;

export function getLLMProvider(): LLMProvider {
  if (!provider) {
    const inner = selectLLMProvider(process.env as ProviderEnv);
    provider = new UsageRecordingProvider(inner);
  }
  return provider;
}
