import type { Claim } from '../claims/types';
import type { FetchPageOutput } from '../tools/fetch/types';
import type { SynthesizeBriefOutput } from '../synthesis/types';

export type ClaimVerificationStatus =
  | 'SUPPORTED'
  | 'UNSUPPORTED'
  | 'CONTRADICTED'
  | 'UNCERTAIN';

export interface SourceRecord {
  sourceId: string;
  source: FetchPageOutput;
}

export interface ClaimVerification {
  claimId: string;
  status: ClaimVerificationStatus;
  rationale: string;
}

export interface VerifyBriefInput {
  brief: SynthesizeBriefOutput;
  claims: Claim[];
  sources: SourceRecord[];
}

export interface VerifyBriefOutput {
  passed: boolean;
  claimVerifications: ClaimVerification[];
}

export interface VerifyBriefConfig {
  /** Minimum fraction of referenced claims that must be SUPPORTED for passed=true. 0..1. */
  minSupportedRatio: number;
  /** If true, any CONTRADICTED claim forces passed=false regardless of ratio. */
  rejectOnContradiction: boolean;
}
