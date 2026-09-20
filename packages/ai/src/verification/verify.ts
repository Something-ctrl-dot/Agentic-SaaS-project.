import { z } from 'zod';
import type { LLMProvider } from '../providers/types';
import { LLMProviderError } from '../providers/types';
import type { Claim } from '../claims/types';
import type {
  VerifyBriefInput,
  VerifyBriefOutput,
  VerifyBriefConfig,
  ClaimVerification,
  SourceRecord,
} from './types';
import { VERIFICATION_SYSTEM_PROMPT, buildVerificationPrompt } from './prompt';

const MAX_CLAIMS = 200;
const MAX_SOURCES_PER_CLAIM = 20;
const MAX_RATIONALE_LENGTH = 500;

const VALID_STATUSES = [
  'SUPPORTED',
  'UNSUPPORTED',
  'CONTRADICTED',
  'UNCERTAIN',
] as const;

const llmOutputSchema = z.object({
  claimVerifications: z
    .array(
      z.object({
        claimId: z.string().min(1).max(200),
        status: z.enum(VALID_STATUSES),
        rationale: z.string().min(1).max(MAX_RATIONALE_LENGTH),
      })
    )
    .max(MAX_CLAIMS),
});

export type VerificationErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_PROVENANCE'
  | 'LLM_UNAVAILABLE'
  | 'TIMEOUT'
  | 'INVALID_OUTPUT'
  | 'CLAIM_SET_MISMATCH'
  | 'VERIFICATION_FAILED';

export class VerificationError extends Error {
  readonly code: VerificationErrorCode;
  readonly cause?: unknown;

  constructor(code: VerificationErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'VerificationError';
    this.code = code;
    this.cause = cause;
  }
}

export const DEFAULT_VERIFY_CONFIG: VerifyBriefConfig = {
  minSupportedRatio: 0.8,
  rejectOnContradiction: true,
};

function mergeConfig(partial?: Partial<VerifyBriefConfig>): VerifyBriefConfig {
  const merged: VerifyBriefConfig = {
    minSupportedRatio: partial?.minSupportedRatio ?? DEFAULT_VERIFY_CONFIG.minSupportedRatio,
    rejectOnContradiction:
      partial?.rejectOnContradiction ?? DEFAULT_VERIFY_CONFIG.rejectOnContradiction,
  };
  if (merged.minSupportedRatio < 0 || merged.minSupportedRatio > 1) {
    throw new VerificationError(
      'INVALID_INPUT',
      'minSupportedRatio must be between 0 and 1'
    );
  }
  return merged;
}

export function computePassed(
  verifications: ClaimVerification[],
  config: VerifyBriefConfig
): boolean {
  if (verifications.length === 0) return false;
  if (
    config.rejectOnContradiction &&
    verifications.some((v) => v.status === 'CONTRADICTED')
  ) {
    return false;
  }
  const supported = verifications.filter((v) => v.status === 'SUPPORTED').length;
  return supported / verifications.length >= config.minSupportedRatio;
}

interface ResolvedClaim {
  claim: Claim;
  evidence: SourceRecord[];
}

function resolveReferencedClaims(input: VerifyBriefInput): ResolvedClaim[] {
  const referencedClaimIds = new Set<string>();
  for (const section of input.brief.sections) {
    for (const cid of section.claimIds) referencedClaimIds.add(cid);
  }

  if (referencedClaimIds.size === 0) {
    throw new VerificationError('INVALID_INPUT', 'Brief references no claims');
  }

  const claimMap = new Map<string, Claim>();
  for (const c of input.claims) claimMap.set(c.id, c);

  const sourceMap = new Map<string, SourceRecord>();
  for (const s of input.sources) sourceMap.set(s.sourceId, s);

  const resolved: ResolvedClaim[] = [];
  for (const cid of referencedClaimIds) {
    const claim = claimMap.get(cid);
    if (!claim) {
      throw new VerificationError(
        'INVALID_PROVENANCE',
        'Brief references unknown claim ID: ' + cid
      );
    }
    if (claim.sourceIds.length === 0) {
      throw new VerificationError(
        'INVALID_PROVENANCE',
        'Claim ' + cid + ' has no source IDs'
      );
    }
    if (claim.sourceIds.length > MAX_SOURCES_PER_CLAIM) {
      throw new VerificationError(
        'INVALID_INPUT',
        'Claim ' + cid + ' has too many source IDs'
      );
    }
    const evidence: SourceRecord[] = [];
    for (const sid of claim.sourceIds) {
      const s = sourceMap.get(sid);
      if (!s) {
        throw new VerificationError(
          'INVALID_PROVENANCE',
          'Claim ' + cid + ' references unknown source ' + sid
        );
      }
      evidence.push(s);
    }
    resolved.push({ claim, evidence });
  }
  return resolved;
}

export async function verifyBrief(
  input: VerifyBriefInput,
  provider: LLMProvider,
  partialConfig?: Partial<VerifyBriefConfig>
): Promise<VerifyBriefOutput> {
  const config = mergeConfig(partialConfig);

  const resolved = resolveReferencedClaims(input);
  if (resolved.length === 0) {
    throw new VerificationError('INVALID_INPUT', 'No claims to verify');
  }

  const prompt = resolved
    .map(({ claim, evidence }) => buildVerificationPrompt(claim, evidence))
    .join('\n\n');

  let llmResponse;
  try {
    llmResponse = await provider.generate({
      systemPrompt: VERIFICATION_SYSTEM_PROMPT,
      prompt,
      schema: llmOutputSchema,
      maxTokens: 3000,
      temperature: 0.1,
    });
  } catch (err) {
    if (err instanceof LLMProviderError) {
      const code: VerificationErrorCode =
        err.code === 'TIMEOUT' ? 'TIMEOUT' : 'LLM_UNAVAILABLE';
      throw new VerificationError(code, err.message, err);
    }
    throw new VerificationError('VERIFICATION_FAILED', 'Provider call failed', err);
  }

  if (llmResponse.parsed === undefined || llmResponse.parsed === null) {
    throw new VerificationError(
      'INVALID_OUTPUT',
      'Provider returned no parsed structure'
    );
  }

  const parsed = llmOutputSchema.safeParse(llmResponse.parsed);
  if (!parsed.success) {
    throw new VerificationError(
      'INVALID_OUTPUT',
      'Malformed verification payload: ' + parsed.error.message
    );
  }

  const referencedIds = new Set(resolved.map((r) => r.claim.id));
  const seenIds = new Set<string>();

  for (const v of parsed.data.claimVerifications) {
    if (seenIds.has(v.claimId)) {
      throw new VerificationError(
        'CLAIM_SET_MISMATCH',
        'Duplicate claim ID in verification response: ' + v.claimId
      );
    }
    if (!referencedIds.has(v.claimId)) {
      throw new VerificationError(
        'CLAIM_SET_MISMATCH',
        'Verification response contains unknown claim ID: ' + v.claimId
      );
    }
    seenIds.add(v.claimId);
  }

  for (const cid of referencedIds) {
    if (!seenIds.has(cid)) {
      throw new VerificationError(
        'CLAIM_SET_MISMATCH',
        'Verification response omitted referenced claim: ' + cid
      );
    }
  }

  const claimVerifications: ClaimVerification[] = parsed.data.claimVerifications.map(
    (v) => ({
      claimId: v.claimId,
      status: v.status,
      rationale: v.rationale.trim(),
    })
  );

  const passed = computePassed(claimVerifications, config);

  return { passed, claimVerifications };
}
