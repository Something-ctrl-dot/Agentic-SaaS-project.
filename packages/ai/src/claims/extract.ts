import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { LLMProvider } from '../providers/types';
import { LLMProviderError } from '../providers/types';
import type { ExtractClaimsInput, ExtractClaimsOutput, Claim } from './types';
import { SYSTEM_PROMPT, buildExtractionPrompt } from './prompt';

const MAX_TEXT_LENGTH = 200_000;
const MAX_CLAIMS = 50;
const MIN_CLAIM_LENGTH = 5;
const MAX_CLAIM_LENGTH = 500;

const inputSchema = z.object({
  sourceId: z.string().min(1).max(200),
  source: z.object({
    url: z.string().min(1).max(2000),
    finalUrl: z.string().min(1).max(2000),
    title: z.string().max(500),
    text: z.string().min(1).max(MAX_TEXT_LENGTH),
    httpStatus: z.number().int(),
    contentHash: z.string(),
    retrievedAt: z.string(),
  }),
});

const claimItemSchema = z.preprocess(
  (val) => (typeof val === 'string' ? { text: val } : val),
  z.object({
    text: z.string().min(MIN_CLAIM_LENGTH).max(MAX_CLAIM_LENGTH),
  })
);

const llmOutputSchema = z.object({
  claims: z.array(claimItemSchema).max(MAX_CLAIMS),
});

export type ExtractionErrorCode =
  | 'INVALID_INPUT'
  | 'LLM_UNAVAILABLE'
  | 'TIMEOUT'
  | 'INVALID_OUTPUT'
  | 'EXTRACTION_FAILED';

export class ExtractionError extends Error {
  readonly code: ExtractionErrorCode;
  readonly cause?: unknown;

  constructor(code: ExtractionErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'ExtractionError';
    this.code = code;
    this.cause = cause;
  }
}

function normalizeClaimText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function deriveClaimId(normalizedText: string, sourceId: string): string {
  return createHash('sha256')
    .update(sourceId + '::' + normalizedText)
    .digest('hex')
    .slice(0, 16);
}

export async function extractClaims(
  input: ExtractClaimsInput,
  provider: LLMProvider
): Promise<ExtractClaimsOutput> {
  const parsedInput = inputSchema.safeParse(input);
  if (!parsedInput.success) {
    throw new ExtractionError(
      'INVALID_INPUT',
      'Invalid extraction input: ' + parsedInput.error.message
    );
  }

  const { sourceId, source } = parsedInput.data;

  let llmResponse;
  try {
    llmResponse = await provider.generate({
      systemPrompt: SYSTEM_PROMPT,
      prompt: buildExtractionPrompt({ sourceId, source }),
      schema: llmOutputSchema,
      maxTokens: 2000,
      temperature: 0.1,
    });
  } catch (err) {
    if (err instanceof LLMProviderError) {
      const code: ExtractionErrorCode =
        err.code === 'TIMEOUT' ? 'TIMEOUT' : 'LLM_UNAVAILABLE';
      throw new ExtractionError(code, err.message, err);
    }
    throw new ExtractionError(
      'EXTRACTION_FAILED',
      'Provider call failed',
      err
    );
  }

  if (llmResponse.parsed === undefined || llmResponse.parsed === null) {
    throw new ExtractionError(
      'INVALID_OUTPUT',
      'Provider returned no parsed structure'
    );
  }

  const llmParsed = llmOutputSchema.safeParse(llmResponse.parsed);
  if (!llmParsed.success) {
    throw new ExtractionError(
      'INVALID_OUTPUT',
      'Malformed claims payload: ' + llmParsed.error.message
    );
  }

  const seen = new Set<string>();
  const claims: Claim[] = [];

  for (const rawClaim of llmParsed.data.claims) {
    const normalized = normalizeClaimText(rawClaim.text);
    if (normalized.length < MIN_CLAIM_LENGTH) continue;
    const dedupKey = normalized.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    claims.push({
      id: deriveClaimId(normalized, sourceId),
      text: normalized,
      sourceIds: [sourceId],
    });
  }

  return { claims };
}
