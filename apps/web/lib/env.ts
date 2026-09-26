/**
 * Phase 3.19: startup environment validation for apps/web.
 *
 * Called once at server boot from instrumentation.ts register(). Fail-fast
 * on missing required variables. Never prints values.
 *
 * Pure function. No module-load side effects. No imports.
 */

const REQUIRED_VARS = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'DATABASE_URL',
] as const;

export function validateStartupEnv(env: NodeJS.ProcessEnv = process.env): void {
  const missing: string[] = [];
  for (const name of REQUIRED_VARS) {
    const v = env[name];
    if (v === undefined || v === null || v === '') {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      'Missing required environment variable(s): ' + missing.join(', ')
    );
  }
}
