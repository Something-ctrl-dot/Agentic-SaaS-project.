import {
  extractClaims,
  ExtractionError,
  LLMProviderError,
  type ExtractClaimsInput,
  type ExtractClaimsOutput,
} from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';
import { getLLMProvider } from '../ai/client';

/**
 * Temporal Activity: extract structured claims from a fetched source.
 *
 * Thin wrapper around @agentic/ai `extractClaims`.
 * All provenance enforcement, deduplication, and prompt-injection
 * isolation live in the library function.
 *
 * Retry semantics:
 *   - INVALID_INPUT      -> non-retryable (bad input; caller must fix)
 *   - LLM_UNAVAILABLE    -> retryable (Temporal backoff)
 *   - TIMEOUT            -> retryable
 *   - INVALID_OUTPUT     -> non-retryable (model consistently malformed)
 *   - EXTRACTION_FAILED  -> retryable
 */
export async function extractClaimsActivity(
  input: ExtractClaimsInput
): Promise<ExtractClaimsOutput> {
  try {
    const provider = getLLMProvider();
    return await extractClaims(input, provider);
  } catch (err) {
    if (err instanceof ExtractionError) {
      const cause = err.cause;
      const budgetExceeded =
        cause instanceof LLMProviderError && cause.code === 'BUDGET_EXCEEDED';
      const nonRetryable =
        budgetExceeded ||
        err.code === 'INVALID_INPUT' ||
        err.code === 'INVALID_OUTPUT';
      if (budgetExceeded) {
        throw new ApplicationFailure(
          err.message,
          'LLM_BUDGET_EXCEEDED',
          true
        );
      }
      if (
        cause instanceof LLMProviderError &&
        typeof cause.retryAfterMs === 'number' &&
        Number.isFinite(cause.retryAfterMs)
      ) {
        throw ApplicationFailure.create({
          message: err.message,
          type: 'ExtractionError.' + err.code,
          nonRetryable,
          nextRetryDelay: cause.retryAfterMs,
        });
      }
      throw new ApplicationFailure(
        err.message,
        'ExtractionError.' + err.code,
        nonRetryable
      );
    }
    throw err;
  }
}
