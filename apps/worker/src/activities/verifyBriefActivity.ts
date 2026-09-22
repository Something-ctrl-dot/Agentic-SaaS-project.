import {
  verifyBrief,
  VerificationError,
  LLMProviderError,
  type VerifyBriefInput,
  type VerifyBriefOutput,
  type VerifyBriefConfig,
} from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';
import { getLLMProvider } from '../ai/client';

/**
 * Temporal Activity: verify a synthesized brief against source evidence.
 *
 * Thin wrapper around @agentic/ai `verifyBrief`.
 * All claim resolution, provenance enforcement, and prompt-injection
 * isolation live in the library function.
 *
 * Configuration precedence:
 *   explicit `config` argument  >  environment-derived default  >  library default
 *
 * Environment (worker-side, following apps/worker/src/ai/client.ts convention):
 *   VERIFY_BRIEF_MIN_SUPPORTED_RATIO      number in [0, 1]
 *   VERIFY_BRIEF_REJECT_ON_CONTRADICTION  literal "true" / "false"
 *
 * Absent or unrecognized values fall through to the library default.
 * Range validation of minSupportedRatio remains authoritative in
 * `verifyBrief`'s mergeConfig (VerificationError INVALID_INPUT).
 *
 * Retry semantics:
 *   - INVALID_INPUT       -> non-retryable (bad caller input / bad env)
 *   - INVALID_PROVENANCE  -> non-retryable (broken claim/source linkage)
 *   - INVALID_OUTPUT      -> non-retryable (model consistently malformed)
 *   - CLAIM_SET_MISMATCH  -> non-retryable (model omitted/invented claim IDs)
 *   - LLM_UNAVAILABLE     -> retryable (Temporal backoff)
 *   - TIMEOUT             -> retryable
 *   - VERIFICATION_FAILED -> retryable
 */
export async function verifyBriefActivity(
  input: VerifyBriefInput,
  config?: Partial<VerifyBriefConfig>
): Promise<VerifyBriefOutput> {
  try {
    const provider = getLLMProvider();
    const effectiveConfig: Partial<VerifyBriefConfig> = {
      ...readEnvConfig(),
      ...config,
    };
    return await verifyBrief(input, provider, effectiveConfig);
  } catch (err) {
    if (err instanceof VerificationError) {
      const cause = err.cause;
      const budgetExceeded =
        cause instanceof LLMProviderError && cause.code === 'BUDGET_EXCEEDED';
      if (budgetExceeded) {
        throw new ApplicationFailure(
          err.message,
          'LLM_BUDGET_EXCEEDED',
          true
        );
      }
      const nonRetryable =
        err.code === 'INVALID_INPUT' ||
        err.code === 'INVALID_PROVENANCE' ||
        err.code === 'INVALID_OUTPUT' ||
        err.code === 'CLAIM_SET_MISMATCH';
      throw new ApplicationFailure(
        err.message,
        'VerificationError.' + err.code,
        nonRetryable
      );
    }
    throw err;
  }
}

function readEnvConfig(): Partial<VerifyBriefConfig> {
  const config: Partial<VerifyBriefConfig> = {};

  const ratioRaw = process.env.VERIFY_BRIEF_MIN_SUPPORTED_RATIO;
  if (ratioRaw !== undefined && ratioRaw !== '') {
    const ratio = Number(ratioRaw);
    if (!Number.isFinite(ratio)) {
      throw new VerificationError(
        'INVALID_INPUT',
        'VERIFY_BRIEF_MIN_SUPPORTED_RATIO must be a finite number, got: ' +
          ratioRaw
      );
    }
    config.minSupportedRatio = ratio;
  }

  const rejectRaw = process.env.VERIFY_BRIEF_REJECT_ON_CONTRADICTION;
  if (rejectRaw === 'true') {
    config.rejectOnContradiction = true;
  } else if (rejectRaw === 'false') {
    config.rejectOnContradiction = false;
  }

  return config;
}
