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

export interface UserOrganization {
  id: string;
  name: string;
  role: MembershipRole;
}

export async function listUserOrganizations(
  userId: string
): Promise<UserOrganization[]> {
  return withUserContext(userId, async (client) => {
    const result = await client.query<{
      id: string;
      name: string;
      role: MembershipRole;
    }>(
      `SELECT o.id, o.name, m.role
       FROM app.organization_memberships m
       INNER JOIN app.organizations o ON o.id = m.organization_id
       WHERE m.user_id = $1
       ORDER BY o.name ASC`,
      [userId]
    );
    return result.rows;
  });
}
