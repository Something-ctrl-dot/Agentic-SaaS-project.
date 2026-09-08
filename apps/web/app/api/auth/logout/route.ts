import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';

export async function POST() {
  try {
    const supabase = await getServerClient();
    const { error } = await supabase.auth.signOut();

    if (error) {
      console.error('Logout error:', error);
    }

    return Response.json({ success: true });
  } catch (err) {
    console.error('Logout error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}
