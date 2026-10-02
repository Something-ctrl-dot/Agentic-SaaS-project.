export interface RetrievedProductChunk {
  chunkId: string;
  productId: string;
  productName: string;
  section: string | null;
  text: string;
  sourceDocument: string;
  sourceUrl: string | null;
  similarity: number;
}

export interface AssessProductFitInput {
  account: {
    name: string;
    domain: string | null;
    location: string | null;
    industry: string | null;
  };
  leadRationale: string;
  retrievedChunks: RetrievedProductChunk[];
}

export interface ProductFitCitation {
  chunkId: string;
  productId: string;
  productName: string;
  section: string | null;
  sourceDocument: string;
  quotedSpan: string;
}

export interface AssessProductFitResult {
  recommendation: string | null;
  citations: ProductFitCitation[];
  refused: boolean;
  refusalReason: string | null;
}

export type ProductFitErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_OUTPUT'
  | 'INVALID_CITATION'
  | 'INVALID_PRODUCT_REF'
  | 'LLM_UNAVAILABLE'
  | 'TIMEOUT'
  | 'PRODUCT_FIT_FAILED';

export class ProductFitError extends Error {
  readonly code: ProductFitErrorCode;
  readonly cause?: unknown;

  constructor(code: ProductFitErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'ProductFitError';
    this.code = code;
    this.cause = cause;
  }
}
