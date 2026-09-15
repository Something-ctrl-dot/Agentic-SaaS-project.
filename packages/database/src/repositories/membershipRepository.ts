import { withUserContext } from '../transaction';

export type MembershipRole = 'owner' | 'admin' | 'member';

export interface MembershipCheckResult {
  isMember: boolean;
  role: MembershipRole | null;
}

export async function checkMembership(
  userId: string,
  organizationId: string
): Promise<MembershipCheckResult> {
  return withUserContext(userId, async (client) => {
    const result = await client.query<{ role: MembershipRole }>(
      `SELECT role FROM app.organization_memberships
       WHERE organization_id = $1 AND user_id = $2`,
      [organizationId, userId]
    );
    if (result.rows.length === 0) {
      return { isMember: false, role: null };
    }
    return { isMember: true, role: result.rows[0].role };
  });
}

export async function checkProjectOwnership(
  userId: string,
  organizationId: string,
  projectId: string
): Promise<boolean> {
  return withUserContext(userId, async (client) => {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM app.projects
       WHERE id = $1 AND organization_id = $2`,
      [projectId, organizationId]
    );
    return result.rows.length > 0;
  });
}
