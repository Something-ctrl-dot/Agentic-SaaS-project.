import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export type ApprovalDecision = 'approved' | 'edited' | 'rejected';

export interface Approval {
  id: string;
  organization_id: string;
  draft_id: string;
  decision: ApprovalDecision;
  decided_by: string;
  decided_at: Date;
  notes: string | null;
}

export interface CreateApprovalInput {
  organizationId: string;
  draftId: string;
  decision: ApprovalDecision;
  decidedBy: string;
  notes?: string | null;
}

export async function createApproval(
  input: CreateApprovalInput
): Promise<Approval> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<Approval>(
      `INSERT INTO app.approvals
         (organization_id, draft_id, decision, decided_by, notes)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        input.organizationId,
        input.draftId,
        input.decision,
        input.decidedBy,
        input.notes ?? null,
      ]
    );
    return result.rows[0];
  });
}

export async function findApprovalByDraftId(
  draftId: string,
  organizationId: string
): Promise<Approval | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Approval>(
      'SELECT * FROM app.approvals WHERE draft_id = $1 AND organization_id = $2',
      [draftId, organizationId]
    );
    return result.rows[0] || null;
  });
}
