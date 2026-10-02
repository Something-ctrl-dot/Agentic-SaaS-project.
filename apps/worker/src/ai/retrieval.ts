import {
  OllamaEmbeddingProvider,
  type EmbeddingProvider,
} from '@agentic/ai';

let cached: EmbeddingProvider | null = null;

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function floatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return n;
}

/**
 * Returns the singleton embedding provider for the worker process.
 * V2-D supports only Ollama (local, free, deterministic).
 */
export function getEmbeddingProvider(): EmbeddingProvider {
  if (cached) return cached;
  const providerName = (process.env.EMBEDDING_PROVIDER || 'ollama').trim().toLowerCase();
  if (providerName !== 'ollama') {
    throw new Error(
      'Unsupported EMBEDDING_PROVIDER: "' + providerName + '". Supported: ollama.'
    );
  }
  const baseUrl =
    process.env.OLLAMA_EMBEDDING_URL ||
    process.env.OLLAMA_URL ||
    'http://localhost:11434';
  const model = process.env.OLLAMA_EMBEDDING_MODEL || 'nomic-embed-text';
  const timeoutMs = positiveIntEnv('EMBEDDING_TIMEOUT_MS', 30000);
  cached = new OllamaEmbeddingProvider({ baseUrl, model, timeoutMs });
  return cached;
}

export function resetEmbeddingProviderForTests(): void {
  cached = null;
}

export function getRetrievalConfig() {
  return {
    topK: positiveIntEnv('PRODUCT_FIT_TOP_K', 8),
    minSimilarity: floatEnv('PRODUCT_FIT_MIN_SIMILARITY', 0.55),
    maxQueryChars: positiveIntEnv('PRODUCT_FIT_MAX_QUERY_CHARS', 1500),
    maxChunkChars: positiveIntEnv('PRODUCT_FIT_MAX_CHUNK_CHARS', 1200),
    citationSpanChars: positiveIntEnv('PRODUCT_FIT_CITATION_SPAN_CHARS', 500),
    hardCap: 20,
  };
}
