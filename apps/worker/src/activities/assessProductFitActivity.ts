import { ApplicationFailure } from '@temporalio/common';
import {
  assessProductFit,
  ProductFitError,
  LLMProviderError,
  type ProductFitCitation,
} from '@agentic/ai';
import {
  createProductFit,
  type RetrievedChunk,
} from '@agentic/database';
import { getLLMProvider } from '../ai/client';

export interface AssessProductFitActivityInput {
  organizationId: string;
  leadId: string;
  account: {
    name: string;
    domain: string | null;
    location: string | null;
    industry: string | null;
  };
  leadRationale: string;
  query: string;
  retrievedChunks: RetrievedChunk[];
}

export interface AssessProductFitActivityOutput {
  productFitId: string;
  recommendation: string | null;
  citations: ProductFitCitation[];
  refused: boolean;
  refusalReason: string | null;
}

export async function assessProductFitActivity(
  input: AssessProductFitActivityInput
): Promise<AssessProductFitActivityOutput> {
  try {
    const provider = getLLMProvider();
    const result = await assessProductFit(
      {
        account: input.account,
        leadRationale: input.leadRationale,
        retrievedChunks: input.retrievedChunks,
      },
      provider
    );

    const persisted = await createProductFit({
      organizationId: input.organizationId,
      leadId: input.leadId,
      recommendation: result.recommendation,
      citations: result.citations as unknown[],
      refused: result.refused,
      refusalReason: result.refusalReason,
    });

    return {
      productFitId: persisted.id,
      recommendation: result.recommendation,
      citations: result.citations,
      refused: result.refused,
      refusalReason: result.refusalReason,
    };
  } catch (err) {
    if (err instanceof ProductFitError) {
      const cause = err.cause;
      const budgetExceeded =
        cause instanceof LLMProviderError && cause.code === 'BUDGET_EXCEEDED';
      if (budgetExceeded) {
        throw new ApplicationFailure(err.message, 'LLM_BUDGET_EXCEEDED', true);
      }
      const nonRetryable =
        err.code === 'INVALID_INPUT' ||
        err.code === 'INVALID_OUTPUT' ||
        err.code === 'INVALID_CITATION' ||
        err.code === 'INVALID_PRODUCT_REF';
      throw new ApplicationFailure(
        err.message,
        'ProductFitError.' + err.code,
        nonRetryable
      );
    }
    throw err;
  }
}
