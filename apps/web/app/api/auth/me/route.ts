import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';

export async function GET() {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error } = await supabase.auth.getUser();

    if (error || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    return Response.json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.user_metadata?.full_name || '',
      },
    });
  } catch (err) {
    console.error('Me error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}
