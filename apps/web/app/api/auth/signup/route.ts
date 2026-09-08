import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError, mapAuthError } from '@/lib/errors';

const signupSchema = z.object({
  email: z.string().email('Invalid email address').transform((v) => v.toLowerCase().trim()),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  fullName: z.string().max(200).optional(),
});

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const parsed = signupSchema.safeParse(body);

    if (!parsed.success) {
      const firstError = parsed.error.errors[0];
      return apiError('VALIDATION_ERROR', firstError?.message || 'Invalid input', 400);
    }

    const { email, password, fullName } = parsed.data;
    const supabase = await getServerClient();

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: fullName || '' },
        emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000'}/`,
      },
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
    }, { status: 201 });
  } catch (err) {
    console.error('Signup error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}
