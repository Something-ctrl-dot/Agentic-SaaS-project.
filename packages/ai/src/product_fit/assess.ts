import { z } from 'zod';
import type { LLMProvider } from '../providers/types';
import { LLMProviderError } from '../providers/types';
import { KAI_SYSTEM_PROMPT, buildProductFitPrompt } from './prompt';
import {
  ProductFitError,
  type AssessProductFitInput,
  type AssessProductFitResult,
  type ProductFitCitation,
} from './types';

const MAX_RECOMMENDATION_LENGTH = 2000;
const MAX_REFUSAL_REASON_LENGTH = 500;
const MAX_CITATIONS = 30;
const MAX_PRODUCT_IDS = 10;
const MAX_QUOTED_SPAN_LENGTH = 500;

const llmOutputSchema = z.object({
  recommendation: z.string().max(MAX_RECOMMENDATION_LENGTH),
  recommendedProductIds: z.array(z.string().min(1).max(200)).max(MAX_PRODUCT_IDS),
  citations: z
    .array(
      z.object({
        chunkId: z.string().min(1).max(200),
        quotedSpan: z.string().min(1).max(MAX_QUOTED_SPAN_LENGTH),
      })
    )
    .max(MAX_CITATIONS),
  refused: z.boolean(),
  refusalReason: z.string().max(MAX_REFUSAL_REASON_LENGTH).nullable(),
});

export async function assessProductFit(
  input: AssessProductFitInput,
  provider: LLMProvider
): Promise<AssessProductFitResult> {
  if (
    !input ||
    typeof input !== 'object' ||
    !input.account ||
    typeof input.account.name !== 'string' ||
    input.account.name.trim() === ''
  ) {
    throw new ProductFitError('INVALID_INPUT', 'account.name is required');
  }
  if (!Array.isArray(input.retrievedChunks)) {
    throw new ProductFitError('INVALID_INPUT', 'retrievedChunks must be an array');
  }

  // Deterministic refusal: no evidence means no LLM call, no output beyond refusal.
  if (input.retrievedChunks.length === 0) {
    return {
      recommendation: null,
      citations: [],
      refused: true,
      refusalReason: 'insufficient evidence',
    };
  }

  const prompt = buildProductFitPrompt(input);

  let llmResponse;
  try {
    llmResponse = await provider.generate({
      systemPrompt: KAI_SYSTEM_PROMPT,
      prompt,
      schema: llmOutputSchema,
      maxTokens: 2000,
      temperature: 0.1,
    });
  } catch (err) {
    if (err instanceof LLMProviderError) {
      const code = err.code === 'TIMEOUT' ? 'TIMEOUT' : 'LLM_UNAVAILABLE';
      throw new ProductFitError(code, err.message, err);
    }
    throw new ProductFitError('PRODUCT_FIT_FAILED', 'Provider call failed', err);
  }

  if (llmResponse.parsed === undefined || llmResponse.parsed === null) {
    throw new ProductFitError('INVALID_OUTPUT', 'Provider returned no parsed structure');
  }

  const parsed = llmOutputSchema.safeParse(llmResponse.parsed);
  if (!parsed.success) {
    throw new ProductFitError(
      'INVALID_OUTPUT',
      'Malformed product-fit payload: ' + parsed.error.message
    );
  }

  const chunkById = new Map(input.retrievedChunks.map((c) => [c.chunkId, c]));
  const productsInChunks = new Set(input.retrievedChunks.map((c) => c.productId));

  for (const pid of parsed.data.recommendedProductIds) {
    if (!productsInChunks.has(pid)) {
      throw new ProductFitError(
        'INVALID_PRODUCT_REF',
        'recommended product not present in retrieved evidence: ' + pid
      );
    }
  }

  const citations: ProductFitCitation[] = [];
  for (const c of parsed.data.citations) {
    const chunk = chunkById.get(c.chunkId);
    if (!chunk) {
      throw new ProductFitError(
        'INVALID_CITATION',
        'citation references unknown chunkId: ' + c.chunkId
      );
    }
    if (!chunk.text.includes(c.quotedSpan)) {
      throw new ProductFitError(
        'INVALID_CITATION',
        'quotedSpan is not an exact substring of chunk ' + c.chunkId
      );
    }
    citations.push({
      chunkId: chunk.chunkId,
      productId: chunk.productId,
      productName: chunk.productName,
      section: chunk.section,
      sourceDocument: chunk.sourceDocument,
      quotedSpan: c.quotedSpan,
    });
  }

  if (parsed.data.refused) {
    const reason =
      parsed.data.refusalReason && parsed.data.refusalReason.trim().length > 0
        ? parsed.data.refusalReason
        : 'insufficient evidence';
    return {
      recommendation: null,
      citations,
      refused: true,
      refusalReason: reason,
    };
  }

  if (parsed.data.recommendation.trim().length === 0) {
    throw new ProductFitError(
      'INVALID_OUTPUT',
      'recommendation required when refused=false'
    );
  }

  return {
    recommendation: parsed.data.recommendation,
    citations,
    refused: false,
    refusalReason: null,
  };
}
