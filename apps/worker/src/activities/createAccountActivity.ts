import { createAccount, type Account } from '@agentic/database';
import { ApplicationFailure } from '@temporalio/common';

/**
 * Temporal Activity: create an account via the V2-A accountRepository.
 * Thin wrapper. No business logic lives here.
 *
 * Non-retryable on any failure: a unique-violation on
 * (organization_id, name) is a deterministic error the caller must resolve.
 */
export interface CreateAccountActivityInput {
  organizationId: string;
  name: string;
  domain: string | null;
  location: string | null;
  industry: string | null;
  evidence?: unknown;
}

export async function createAccountActivity(
  input: CreateAccountActivityInput
): Promise<Account> {
  try {
    return await createAccount({
      organizationId: input.organizationId,
      name: input.name,
      domain: input.domain,
      location: input.location,
      industry: input.industry,
      evidence: input.evidence,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ApplicationFailure(msg, 'CreateAccountError', true);
  }
}
