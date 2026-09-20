import { z } from 'zod';
import type { LLMProvider } from '../providers/types';
import { LLMProviderError } from '../providers/types';
import type { Claim } from '../claims/types';
import type {
  SynthesizeBriefInput,
  SynthesizeBriefOutput,
  BriefSection,
} from './types';
import { SYNTHESIS_SYSTEM_PROMPT, buildSynthesisPrompt } from './prompt';

const MAX_BUNDLES = 20;
const MAX_CLAIMS_PER_BUNDLE = 200;
const MAX_TOTAL_CLAIMS = 500;
const MAX_SUMMARY_LENGTH = 4000;
const MAX_SECTIONS = 12;
const MAX_CLAIMS_PER_SECTION = 50;
const MIN_SECTION_TITLE_LENGTH = 1;
const MAX_SECTION_TITLE_LENGTH = 100;

const bundleSchema = z.object({
  sourceId: z.string().min(1).max(200),
  claims: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        text: z.string().min(1).max(2000),
        sourceIds: z.array(z.string().min(1).max(200)).min(1),
      })
    )
    .max(MAX_CLAIMS_PER_BUNDLE),
});

const inputSchema = z.object({
  bundles: z.array(bundleSchema).min(1).max(MAX_BUNDLES),
});

const llmOutputSchema = z.object({
  summary: z.string().min(1).max(MAX_SUMMARY_LENGTH),
  sections: z
    .array(
      z.object({
        title: z
          .string()
          .min(MIN_SECTION_TITLE_LENGTH)
          .max(MAX_SECTION_TITLE_LENGTH),
        claims: z.array(z.string().min(1).max(200)).max(MAX_CLAIMS_PER_SECTION),
      })
    )
    .max(MAX_SECTIONS),
});

export type SynthesisErrorCode =
  | 'INVALID_INPUT'
  | 'LLM_UNAVAILABLE'
  | 'TIMEOUT'
  | 'INVALID_OUTPUT'
  | 'UNKNOWN_CLAIM_ID'
  | 'SYNTHESIS_FAILED';

export class SynthesisError extends Error {
  readonly code: SynthesisErrorCode;
  readonly cause?: unknown;

  constructor(code: SynthesisErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'SynthesisError';
    this.code = code;
    this.cause = cause;
  }
}

function buildClaimUniverse(input: SynthesizeBriefInput): Map<string, Claim> {
  const universe = new Map<string, Claim>();
  for (const bundle of input.bundles) {
    for (const claim of bundle.claims) {
      if (!universe.has(claim.id)) {
        universe.set(claim.id, claim);
      }
    }
  }
  return universe;
}

function validateInput(input: SynthesizeBriefInput): void {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    throw new SynthesisError(
      'INVALID_INPUT',
      'Invalid synthesis input: ' + parsed.error.message
    );
  }

  const sourceUniverse = new Set(
    parsed.data.bundles.map((b) => b.sourceId)
  );

  let totalClaims = 0;
  const seenClaimIds = new Set<string>();

  for (const bundle of parsed.data.bundles) {
    for (const claim of bundle.claims) {
      totalClaims += 1;

      if (seenClaimIds.has(claim.id)) {
        throw new SynthesisError(
          'INVALID_INPUT',
          'Duplicate claim ID in synthesis input: ' + claim.id
        );
      }
      seenClaimIds.add(claim.id);

      for (const sourceId of claim.sourceIds) {
        if (!sourceUniverse.has(sourceId)) {
          throw new SynthesisError(
            'INVALID_INPUT',
            'Claim ' + claim.id + ' references unknown source ' + sourceId
          );
        }
      }
    }
  }

  if (totalClaims > MAX_TOTAL_CLAIMS) {
    throw new SynthesisError(
      'INVALID_INPUT',
      'Total claim count ' + totalClaims + ' exceeds limit ' + MAX_TOTAL_CLAIMS
    );
  }
}

export async function synthesizeBrief(
  input: SynthesizeBriefInput,
  provider: LLMProvider
): Promise<SynthesizeBriefOutput> {
  validateInput(input);

  const claimUniverse = buildClaimUniverse(input);

  let llmResponse;
  try {
    llmResponse = await provider.generate({
      systemPrompt: SYNTHESIS_SYSTEM_PROMPT,
      prompt: buildSynthesisPrompt(input),
      schema: llmOutputSchema,
      maxTokens: 3000,
      temperature: 0.2,
    });
  } catch (err) {
    if (err instanceof LLMProviderError) {
      const code: SynthesisErrorCode =
        err.code === 'TIMEOUT' ? 'TIMEOUT' : 'LLM_UNAVAILABLE';
      throw new SynthesisError(code, err.message, err);
    }
    throw new SynthesisError(
      'SYNTHESIS_FAILED',
      'Provider call failed',
      err
    );
  }

  if (llmResponse.parsed === undefined || llmResponse.parsed === null) {
    throw new SynthesisError(
      'INVALID_OUTPUT',
      'Provider returned no parsed structure'
    );
  }

  const llmParsed = llmOutputSchema.safeParse(llmResponse.parsed);
  if (!llmParsed.success) {
    throw new SynthesisError(
      'INVALID_OUTPUT',
      'Malformed synthesis payload: ' + llmParsed.error.message
    );
  }

  const sections: BriefSection[] = [];
  for (const rawSection of llmParsed.data.sections) {
    const seenInSection = new Set<string>();
    const claimIds: string[] = [];
    for (const claimId of rawSection.claims) {
      if (!claimUniverse.has(claimId)) {
        throw new SynthesisError(
          'UNKNOWN_CLAIM_ID',
          'Synthesis referenced unknown claim ID: ' + claimId
        );
      }
      if (seenInSection.has(claimId)) continue;
      seenInSection.add(claimId);
      claimIds.push(claimId);
    }
    sections.push({
      title: rawSection.title.trim(),
      claimIds,
    });
  }

  return {
    summary: llmParsed.data.summary.trim(),
    sections,
  };
}
