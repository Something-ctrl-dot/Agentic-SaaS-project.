import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export interface ProductFit {
  id: string;
  organization_id: string;
  lead_id: string;
  recommendation: string | null;
  citations: unknown[];
  refused: boolean;
  refusal_reason: string | null;
  created_at: Date;
}

export interface CreateProductFitInput {
  organizationId: string;
  leadId: string;
  recommendation: string | null;
  citations: unknown[];
  refused: boolean;
  refusalReason: string | null;
}

export async function createProductFit(
  input: CreateProductFitInput
): Promise<ProductFit> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<ProductFit>(
      `INSERT INTO app.product_fits
         (organization_id, lead_id, recommendation, citations, refused, refusal_reason)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING *`,
      [
        input.organizationId,
        input.leadId,
        input.recommendation,
        JSON.stringify(input.citations),
        input.refused,
        input.refusalReason,
      ]
    );
    return result.rows[0];
  });
}

export async function findProductFitByLeadId(
  leadId: string,
  organizationId: string
): Promise<ProductFit | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<ProductFit>(
      `SELECT * FROM app.product_fits
       WHERE lead_id = $1 AND organization_id = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [leadId, organizationId]
    );
    return result.rows[0] || null;
  });
}
