import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export type LeadStatus = 'pending' | 'qualified' | 'review' | 'rejected';

export interface Lead {
  id: string;
  organization_id: string;
  account_id: string;
  task_id: string | null;
  status: LeadStatus;
  score: number | null;
  rationale: string | null;
  evidence_refs: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface CreateLeadInput {
  organizationId: string;
  accountId: string;
  taskId?: string | null;
  status?: LeadStatus;
  score?: number | null;
  rationale?: string | null;
  evidenceRefs?: unknown;
}

export async function createLead(input: CreateLeadInput): Promise<Lead> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<Lead>(
      `INSERT INTO app.leads
         (organization_id, account_id, task_id, status, score, rationale, evidence_refs)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        input.organizationId,
        input.accountId,
        input.taskId ?? null,
        input.status ?? 'pending',
        input.score ?? null,
        input.rationale ?? null,
        input.evidenceRefs ?? null,
      ]
    );
    return result.rows[0];
  });
}

export async function updateLeadStatus(
  id: string,
  organizationId: string,
  status: LeadStatus,
  score: number | null,
  rationale: string | null
): Promise<Lead | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Lead>(
      `UPDATE app.leads
          SET status = $3,
              score = $4,
              rationale = $5,
              updated_at = now()
        WHERE id = $1 AND organization_id = $2
        RETURNING *`,
      [id, organizationId, status, score, rationale]
    );
    return result.rows[0] || null;
  });
}

export async function findLeadById(
  id: string,
  organizationId: string
): Promise<Lead | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Lead>(
      'SELECT * FROM app.leads WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    return result.rows[0] || null;
  });
}

export async function listLeadsByTask(
  taskId: string,
  organizationId: string
): Promise<Lead[]> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Lead>(
      `SELECT * FROM app.leads
       WHERE task_id = $1 AND organization_id = $2
       ORDER BY created_at ASC`,
      [taskId, organizationId]
    );
    return result.rows;
  });
}
