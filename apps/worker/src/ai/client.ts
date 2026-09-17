import { LLMProvider, OllamaProvider } from '@agentic/ai';

let provider: LLMProvider | null = null;

export function getLLMProvider(): LLMProvider {
  if (!provider) {
    const timeoutMs = process.env.OLLAMA_TIMEOUT_MS ? Number(process.env.OLLAMA_TIMEOUT_MS) : undefined;
    const maxPromptChars = process.env.LLM_MAX_PROMPT_CHARS ? Number(process.env.LLM_MAX_PROMPT_CHARS) : undefined;
    const maxOutputTokens = process.env.LLM_MAX_OUTPUT_TOKENS ? Number(process.env.LLM_MAX_OUTPUT_TOKENS) : undefined;

    provider = new OllamaProvider({
      baseUrl: process.env.OLLAMA_URL,
      defaultModel: process.env.OLLAMA_DEFAULT_MODEL,
      defaultTimeoutMs: timeoutMs,
      maxPromptChars,
      maxOutputTokens,
    });
  }
  return provider;
}
