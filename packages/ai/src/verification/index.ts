export type {
  ClaimVerificationStatus,
  ClaimVerification,
  SourceRecord,
  VerifyBriefInput,
  VerifyBriefOutput,
  VerifyBriefConfig,
} from './types';
export {
  verifyBrief,
  computePassed,
  VerificationError,
  DEFAULT_VERIFY_CONFIG,
} from './verify';
export type { VerificationErrorCode } from './verify';
export { VERIFICATION_SYSTEM_PROMPT, buildVerificationPrompt } from './prompt';
