import { createLead, type Lead } from '@agentic/database';
import { ApplicationFailure } from '@temporalio/common';

/**
 * Temporal Activity: create a lead via the V2-A leadRepository.
 * Thin wrapper. Leo will later transition the lead's status.
 */
export interface CreateLeadActivityInput {
  organizationId: string;
  accountId: string;
  taskId: string | null;
}

export async function createLeadActivity(
  input: CreateLeadActivityInput
): Promise<Lead> {
  try {
    return await createLead({
      organizationId: input.organizationId,
      accountId: input.accountId,
      taskId: input.taskId,
      status: 'pending',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ApplicationFailure(msg, 'CreateLeadError', true);
  }
}
