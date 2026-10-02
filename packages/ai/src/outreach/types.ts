import type { ProductFitCitation } from '../product_fit/types';

export type MayaCitation = ProductFitCitation;

export interface MayaAccount {
  name: string;
  domain: string | null;
  location: string | null;
  industry: string | null;
}

export interface MayaProductFit {
  recommendation: string | null;
  citations: MayaCitation[];
  refused: boolean;
  refusalReason: string | null;
}

export interface GenerateOutreachInput {
  account: MayaAccount;
  leadRationale: string;
  productFit: MayaProductFit;
  language: 'en' | 'hi-en';
}

export interface OutreachDraftPayload {
  subject: string;
  body: string;
}

export interface MayaLLMOutput {
  drafts: OutreachDraftPayload[];
}

export type MayaErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_OUTPUT'
  | 'UNSUPPORTED_CLAIM'
  | 'TIMEOUT'
  | 'LLM_UNAVAILABLE'
  | 'MAYA_FAILED';

export class MayaError extends Error {
  readonly code: MayaErrorCode;
  readonly cause?: unknown;

  constructor(code: MayaErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'MayaError';
    this.code = code;
    this.cause = cause;
  }
}
