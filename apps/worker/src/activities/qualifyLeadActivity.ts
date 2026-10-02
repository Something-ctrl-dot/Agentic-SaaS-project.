import {
  qualifyLead,
  QualifyError,
  LLMProviderError,
  type QualifyLeadInput,
  type QualifyLeadOutput,
  type QualifyConfig,
} from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';
import { getLLMProvider } from '../ai/client';
import { updateLeadStatus } from '@agentic/database';

/**
 * Temporal Activity: qualify a lead through the Leo module and persist the
 * deterministic routing decision via V2-A leadRepository.
 *
 * Thin wrapper around @agentic/ai `qualifyLead`. All prompt construction,
 * Zod validation, evidence-ref cross-check, and deterministic routing live
 * in the library function.
 *
 * Budget enforcement: `getLLMProvider()` returns the provider wrapped by
 * the existing UsageRecordingProvider pipeline (V2-B does not modify that).
 *
 * Configuration precedence:
 *   explicit config argument  >  environment-derived default  >  library default
 *
 * Environment (worker-side, matching verifyBriefActivity convention):
 *   LEO_QUALIFY_LOWER_BOUND   integer 0..100
 *   LEO_QUALIFY_UPPER_BOUND   integer 0..100
 *
 * Retry semantics (mirroring verifyBriefActivity):
 *   - INVALID_INPUT        -> non-retryable
 *   - INVALID_OUTPUT       -> non-retryable
 *   - INVALID_EVIDENCE_REF -> non-retryable
 *   - LLM_UNAVAILABLE      -> retryable
 *   - TIMEOUT              -> retryable
 *   - QUALIFICATION_FAILED -> retryable
 */
export interface QualifyLeadActivityInput {
  organizationId: string;
  leadId: string;
  account: QualifyLeadInput['account'];
  evidence: QualifyLeadInput['evidence'];
  config?: Partial<QualifyConfig>;
}

export async function qualifyLeadActivity(
  input: QualifyLeadActivityInput
): Promise<QualifyLeadOutput> {
  try {
    const provider = getLLMProvider();
    const effectiveConfig: Partial<QualifyConfig> = {
      ...readEnvConfig(),
      ...input.config,
    };

    const result = await qualifyLead(
      { account: input.account, evidence: input.evidence },
      provider,
      effectiveConfig
    );

    const updated = await updateLeadStatus(
      input.leadId,
      input.organizationId,
      result.status,
      result.score,
      result.rationale
    );
    if (updated === null) {
      throw new QualifyError(
        'INVALID_INPUT',
        'Lead not found for this organization'
      );
    }

    return result;
  } catch (err) {
    if (err instanceof QualifyError) {
      const cause = err.cause;
      const budgetExceeded =
        cause instanceof LLMProviderError && cause.code === 'BUDGET_EXCEEDED';
      if (budgetExceeded) {
        throw new ApplicationFailure(err.message, 'LLM_BUDGET_EXCEEDED', true);
      }
      const nonRetryable =
        err.code === 'INVALID_INPUT' ||
        err.code === 'INVALID_OUTPUT' ||
        err.code === 'INVALID_EVIDENCE_REF';
      throw new ApplicationFailure(
        err.message,
        'QualifyError.' + err.code,
        nonRetryable
      );
    }
    throw err;
  }
}

function readEnvConfig(): Partial<QualifyConfig> {
  const config: Partial<QualifyConfig> = {};

  const lowerRaw = process.env.LEO_QUALIFY_LOWER_BOUND;
  if (lowerRaw !== undefined && lowerRaw !== '') {
    const n = Number(lowerRaw);
    if (!Number.isInteger(n)) {
      throw new QualifyError(
        'INVALID_INPUT',
        'LEO_QUALIFY_LOWER_BOUND must be an integer, got: ' + lowerRaw
      );
    }
    config.lowerBound = n;
  }

  const upperRaw = process.env.LEO_QUALIFY_UPPER_BOUND;
  if (upperRaw !== undefined && upperRaw !== '') {
    const n = Number(upperRaw);
    if (!Number.isInteger(n)) {
      throw new QualifyError(
        'INVALID_INPUT',
        'LEO_QUALIFY_UPPER_BOUND must be an integer, got: ' + upperRaw
      );
    }
    config.upperBound = n;
  }

  return config;
}
