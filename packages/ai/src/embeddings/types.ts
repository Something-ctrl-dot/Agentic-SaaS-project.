export interface EmbeddingProvider {
  readonly name: string;
  embed(text: string): Promise<number[]>;
}

export type EmbeddingErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_EMBEDDING'
  | 'EMBEDDING_UNAVAILABLE'
  | 'TIMEOUT';

export class EmbeddingError extends Error {
  readonly code: EmbeddingErrorCode;
  readonly cause?: unknown;

  constructor(code: EmbeddingErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'EmbeddingError';
    this.code = code;
    this.cause = cause;
  }
}

export const EMBEDDING_DIMENSIONS = 768;

export function validateEmbedding(vec: unknown): number[] {
  if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      'INVALID_EMBEDDING',
      'embedding must be an array of ' + EMBEDDING_DIMENSIONS + ' numbers'
    );
  }
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new EmbeddingError(
        'INVALID_EMBEDDING',
        'embedding contains non-finite number at index ' + i
      );
    }
  }
  return vec as number[];
}
