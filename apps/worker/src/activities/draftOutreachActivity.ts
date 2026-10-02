import { ApplicationFailure } from '@temporalio/common';
import {
  generateOutreach,
  MayaError,
  LLMProviderError,
  type GenerateOutreachInput,
} from '@agentic/ai';
import { createDraft } from '@agentic/database';
import { getLLMProvider } from '../ai/client';

export interface DraftOutreachInput {
  organizationId: string;
  taskId: string;
  leadId: string;
  account: {
    name: string;
    domain: string | null;
    location: string | null;
    industry: string | null;
  };
  leadRationale: string;
  productFit: {
    recommendation: string | null;
    citations: GenerateOutreachInput['productFit']['citations'];
    refused: boolean;
    refusalReason: string | null;
  };
  language: 'en' | 'hi-en';
}

export interface DraftOutreachOutput {
  status: 'completed' | 'refused';
  drafts: Array<{
    draftId: string;
    touchIndex: 0 | 1 | 2;
  }>;
  refusalReason: string | null;
}

export async function draftOutreachActivity(
  input: DraftOutreachInput
): Promise<DraftOutreachOutput> {
  // Deterministic refusal gate: zero LLM calls, zero drafts, zero approvals.
  if (
    input.productFit.refused === true ||
    input.productFit.recommendation === null ||
    input.productFit.citations.length === 0
  ) {
    return {
      status: 'refused',
      drafts: [],
      refusalReason: 'insufficient product-fit evidence',
    };
  }

  try {
    const provider = getLLMProvider();
    // Single LLM call producing all three drafts.
    const drafts = await generateOutreach(
      {
        account: input.account,
        leadRationale: input.leadRationale,
        productFit: input.productFit,
        language: input.language,
      },
      provider
    );

    // All three drafts passed validation before any persistence.
    const persisted: Array<{ draftId: string; touchIndex: 0 | 1 | 2 }> = [];
    for (let i = 0; i < drafts.length; i++) {
      const touchIndex = i as 0 | 1 | 2;
      const row = await createDraft({
        organizationId: input.organizationId,
        leadId: input.leadId,
        language: input.language,
        touchIndex,
        subject: drafts[i].subject,
        body: drafts[i].body,
      });
      persisted.push({ draftId: row.id, touchIndex });
    }

    return {
      status: 'completed',
      drafts: persisted,
      refusalReason: null,
    };
  } catch (err) {
    if (err instanceof MayaError) {
      const cause = err.cause;
      const budgetExceeded =
        cause instanceof LLMProviderError && cause.code === 'BUDGET_EXCEEDED';
      if (budgetExceeded) {
        throw new ApplicationFailure(err.message, 'LLM_BUDGET_EXCEEDED', true);
      }
      const nonRetryable =
        err.code === 'INVALID_INPUT' ||
        err.code === 'INVALID_OUTPUT' ||
        err.code === 'UNSUPPORTED_CLAIM';
      throw new ApplicationFailure(
        err.message,
        'MayaError.' + err.code,
        nonRetryable
      );
    }

    // Postgres unique-violation on (lead_id, touch_index): non-retryable.
    const pgCode = (err as { code?: string } | null)?.code;
    if (pgCode === '23505') {
      throw new ApplicationFailure(
        'duplicate (lead_id, touch_index) draft',
        'MayaError.DUPLICATE_DRAFT',
        true
      );
    }

    throw err;
  }
}
