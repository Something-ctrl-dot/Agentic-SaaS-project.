import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError, mapAuthError } from '@/lib/errors';

const loginSchema = z.object({
  email: z.string().email('Invalid email address').transform((v) => v.toLowerCase().trim()),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const parsed = loginSchema.safeParse(body);

    if (!parsed.success) {
      const firstError = parsed.error.errors[0];
      return apiError('VALIDATION_ERROR', firstError?.message || 'Invalid input', 400);
    }

    const { email, password } = parsed.data;
    const supabase = await getServerClient();

    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      const mapped = mapAuthError(error);
      return apiError(mapped.code, mapped.message, mapped.status);
    }

    return Response.json({
      user: {
        id: data.user?.id,
        email: data.user?.email,
        fullName: data.user?.user_metadata?.full_name || '',
      },
    });
  } catch (err) {
    console.error('Login error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}
