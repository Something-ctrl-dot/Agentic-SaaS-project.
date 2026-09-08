import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

// Override the auth URL to point directly to GoTrue root
const authConfig = {
  auth: {
    detectSessionInUrl: false,
    persistSession: true,
    autoRefreshToken: true,
  },
};

// Browser client (for client components)
export function getBrowserClient() {
  return createClient(supabaseUrl, supabaseAnonKey, authConfig);
}

// Server client (for server components and API routes)
export async function getServerClient() {
  const cookieStore = await cookies();

  return createClient(supabaseUrl, supabaseAnonKey, {
    ...authConfig,
    global: {
      headers: {
        cookie: cookieStore.toString(),
      },
    },
    auth: {
      ...authConfig.auth,
      persistSession: true,
      storage: {
        getItem: (key) => cookieStore.get(key)?.value ?? null,
        setItem: (key, value) => {
          cookieStore.set(key, value, { path: '/', httpOnly: true, sameSite: 'lax' });
        },
        removeItem: (key) => {
          cookieStore.delete(key);
        },
      },
    },
  });
}
