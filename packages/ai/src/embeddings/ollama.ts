import {
  EmbeddingError,
  validateEmbedding,
  EMBEDDING_DIMENSIONS,
  type EmbeddingProvider,
} from './types';

export interface OllamaEmbeddingConfig {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
}

interface OllamaEmbeddingResponse {
  embedding?: unknown;
}

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'ollama-embedding';
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(config: OllamaEmbeddingConfig = {}) {
    this.baseUrl = config.baseUrl || 'http://localhost:11434';
    this.model = config.model || 'nomic-embed-text';
    this.timeoutMs = config.timeoutMs ?? 30000;
  }

  async embed(text: string): Promise<number[]> {
    const trimmed = (text || '').trim();
    if (!trimmed) {
      throw new EmbeddingError('INVALID_INPUT', 'text must be non-empty');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.baseUrl + '/api/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, prompt: trimmed }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof Error && err.name === 'AbortError') {
        throw new EmbeddingError('TIMEOUT', 'ollama embedding request timed out', err);
      }
      throw new EmbeddingError('EMBEDDING_UNAVAILABLE', 'failed to reach ollama', err);
    }
    clearTimeout(timeout);

    if (!res.ok) {
      throw new EmbeddingError(
        'EMBEDDING_UNAVAILABLE',
        'ollama returned HTTP ' + res.status
      );
    }

    let json: OllamaEmbeddingResponse;
    try {
      json = (await res.json()) as OllamaEmbeddingResponse;
    } catch (err) {
      throw new EmbeddingError('INVALID_EMBEDDING', 'ollama response was not valid JSON', err);
    }

    if (!Array.isArray(json.embedding)) {
      throw new EmbeddingError('INVALID_EMBEDDING', 'ollama response missing embedding array');
    }

    const vec = validateEmbedding(json.embedding);
    if (vec.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        'INVALID_EMBEDDING',
        'expected ' + EMBEDDING_DIMENSIONS + ' dims, got ' + vec.length
      );
    }
    return vec;
  }
}
