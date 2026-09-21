import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import { listUserOrganizations } from '@agentic/database';

/**
 * GET /api/me/organizations
 *
 * Read-only organization discovery for the authenticated user.
 * Returns only organizations the caller is a member of (RLS-enforced
 * via withUserContext inside listUserOrganizations). The client NEVER
 * supplies a user id — it is derived from the session.
 */
export async function GET() {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const organizations = await listUserOrganizations(user.id);
    return Response.json({ organizations });
  } catch (err) {
    console.error('Organizations listing error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}
