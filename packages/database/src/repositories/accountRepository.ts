import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export interface Account {
  id: string;
  organization_id: string;
  name: string;
  domain: string | null;
  location: string | null;
  industry: string | null;
  evidence: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface CreateAccountInput {
  organizationId: string;
  name: string;
  domain?: string | null;
  location?: string | null;
  industry?: string | null;
  evidence?: unknown;
}

export async function createAccount(input: CreateAccountInput): Promise<Account> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<Account>(
      `INSERT INTO app.accounts
         (organization_id, name, domain, location, industry, evidence)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        input.organizationId,
        input.name,
        input.domain ?? null,
        input.location ?? null,
        input.industry ?? null,
        input.evidence ?? null,
      ]
    );
    return result.rows[0];
  });
}

export async function findAccountById(
  id: string,
  organizationId: string
): Promise<Account | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Account>(
      'SELECT * FROM app.accounts WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    return result.rows[0] || null;
  });
}
