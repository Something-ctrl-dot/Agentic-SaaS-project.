import { ApplicationFailure } from '@temporalio/common';
import {
  searchProductChunks,
  type RetrievedChunk,
} from '@agentic/database';
import { EmbeddingError, validateEmbedding } from '@agentic/ai';
import { getEmbeddingProvider, getRetrievalConfig } from '../ai/retrieval';

export interface RetrieveProductChunksActivityInput {
  organizationId: string;
  taskId: string;
  query: string;
  topK?: number;
}

export async function retrieveProductChunksActivity(
  input: RetrieveProductChunksActivityInput
): Promise<RetrievedChunk[]> {
  const cfg = getRetrievalConfig();

  const raw = (input.query || '').trim();
  if (!raw) {
    throw new ApplicationFailure('query must be non-empty', 'INVALID_INPUT', true);
  }
  const query = raw.length > cfg.maxQueryChars ? raw.slice(0, cfg.maxQueryChars) : raw;

  let topK = input.topK ?? cfg.topK;
  if (!Number.isFinite(topK) || topK <= 0) topK = cfg.topK;
  if (topK > cfg.hardCap) topK = cfg.hardCap;
  topK = Math.floor(topK);

  const provider = getEmbeddingProvider();

  let embedding: number[];
  try {
    embedding = await provider.embed(query);
    validateEmbedding(embedding);
  } catch (err) {
    if (err instanceof EmbeddingError) {
      const nonRetryable = err.code === 'INVALID_INPUT' || err.code === 'INVALID_EMBEDDING';
      throw new ApplicationFailure(
        err.message,
        'EmbeddingError.' + err.code,
        nonRetryable
      );
    }
    throw new ApplicationFailure(
      err instanceof Error ? err.message : String(err),
      'EMBEDDING_UNAVAILABLE',
      false
    );
  }

  let chunks: RetrievedChunk[];
  try {
    chunks = await searchProductChunks(embedding, topK);
  } catch (err) {
    throw new ApplicationFailure(
      err instanceof Error ? err.message : String(err),
      'RETRIEVAL_UNAVAILABLE',
      false
    );
  }

  return chunks.filter((c) => c.similarity >= cfg.minSimilarity);
}
