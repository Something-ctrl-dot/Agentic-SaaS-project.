export type LeadRouteStatus = 'rejected' | 'review' | 'qualified';

export interface QualifyLeadInput {
  account: {
    name: string;
    domain: string | null;
    location: string | null;
    industry: string | null;
  };
  evidence: Array<{
    id: string;
    text: string;
  }>;
}

export interface QualifyLeadOutput {
  /** Deterministic routing decision, computed from score + config. */
  status: LeadRouteStatus;
  /** Score proposed by the LLM (0..100), validated by Zod. */
  score: number;
  /** Rationale from the LLM, preserved verbatim. Explanatory only. */
  rationale: string;
  /** Evidence IDs cited by the LLM, verified against input evidence. */
  evidenceRefs: string[];
}

/**
 * Approved PROTOTYPE defaults (V2-B), not derived from the repository.
 * Treat as configuration; endpoints are product-tunable.
 */
export interface QualifyConfig {
  /** score < lowerBound -> rejected; score == lowerBound -> review. */
  lowerBound: number;
  /** score > upperBound -> qualified; score == upperBound -> review. */
  upperBound: number;
}

export type QualifyErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_OUTPUT'
  | 'INVALID_EVIDENCE_REF'
  | 'LLM_UNAVAILABLE'
  | 'TIMEOUT'
  | 'QUALIFICATION_FAILED';

export class QualifyError extends Error {
  readonly code: QualifyErrorCode;
  readonly cause?: unknown;

  constructor(code: QualifyErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'QualifyError';
    this.code = code;
    this.cause = cause;
  }
}
