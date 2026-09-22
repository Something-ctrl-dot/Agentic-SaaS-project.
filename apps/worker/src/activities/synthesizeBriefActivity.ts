import {
  synthesizeBrief,
  SynthesisError,
  LLMProviderError,
  type SynthesizeBriefInput,
  type SynthesizeBriefOutput,
} from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';
import { getLLMProvider } from '../ai/client';

/**
 * Temporal Activity: synthesize a research brief from provenance-linked claims.
 *
 * Thin wrapper around @agentic/ai `synthesizeBrief`.
 * All claim-ID provenance enforcement, input validation, and prompt-injection
 * isolation live in the library function.
 *
 * Retry semantics:
 *   - INVALID_INPUT      -> non-retryable (bad input; caller must fix)
 *   - UNKNOWN_CLAIM_ID   -> non-retryable (model produced invalid provenance)
 *   - INVALID_OUTPUT     -> non-retryable (model consistently malformed)
 *   - LLM_UNAVAILABLE    -> retryable (Temporal backoff)
 *   - TIMEOUT            -> retryable
 *   - SYNTHESIS_FAILED   -> retryable
 */
export async function synthesizeBriefActivity(
  input: SynthesizeBriefInput
): Promise<SynthesizeBriefOutput> {
  try {
    const provider = getLLMProvider();
    return await synthesizeBrief(input, provider);
  } catch (err) {
    if (err instanceof SynthesisError) {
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
        err.code === 'INVALID_OUTPUT' ||
        err.code === 'UNKNOWN_CLAIM_ID';
      throw new ApplicationFailure(
        err.message,
        'SynthesisError.' + err.code,
        nonRetryable
      );
    }
    throw err;
  }
}
