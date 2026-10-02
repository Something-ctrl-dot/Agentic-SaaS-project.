import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export type DraftState = 'draft' | 'approved' | 'edited' | 'rejected';
export type DraftLanguage = 'en' | 'hi-en';

export interface OutreachDraft {
  id: string;
  organization_id: string;
  lead_id: string;
  language: DraftLanguage;
  touch_index: number;
  subject: string | null;
  body: string | null;
  state: DraftState;
  created_at: Date;
  updated_at: Date;
}

export interface CreateDraftInput {
  organizationId: string;
  leadId: string;
  language: DraftLanguage;
  touchIndex: number;
  subject: string | null;
  body: string | null;
}

export async function createDraft(input: CreateDraftInput): Promise<OutreachDraft> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<OutreachDraft>(
      `INSERT INTO app.outreach_drafts
         (organization_id, lead_id, language, touch_index, subject, body, state)
       VALUES ($1, $2, $3, $4, $5, $6, 'draft')
       RETURNING *`,
      [
        input.organizationId,
        input.leadId,
        input.language,
        input.touchIndex,
        input.subject,
        input.body,
      ]
    );
    return result.rows[0];
  });
}

export async function updateDraftState(
  id: string,
  organizationId: string,
  state: DraftState,
  subject: string | null,
  body: string | null
): Promise<OutreachDraft | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<OutreachDraft>(
      `UPDATE app.outreach_drafts
          SET state = $3,
              subject = COALESCE($4, subject),
              body = COALESCE($5, body),
              updated_at = now()
        WHERE id = $1 AND organization_id = $2
        RETURNING *`,
      [id, organizationId, state, subject, body]
    );
    return result.rows[0] || null;
  });
}

export async function listDraftsByOrganization(
  organizationId: string,
  state?: DraftState
): Promise<OutreachDraft[]> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    if (state) {
      const result = await client.query<OutreachDraft>(
        `SELECT * FROM app.outreach_drafts
         WHERE organization_id = $1 AND state = $2
         ORDER BY created_at DESC`,
        [organizationId, state]
      );
      return result.rows;
    }
    const result = await client.query<OutreachDraft>(
      `SELECT * FROM app.outreach_drafts
       WHERE organization_id = $1
       ORDER BY created_at DESC`,
      [organizationId]
    );
    return result.rows;
  });
}
