/**
 * Phase 3.19: liveness endpoint.
 *
 * Dependency-free. No DB, no Supabase, no Temporal. Middleware bypasses
 * this path via the matcher exclusion in apps/web/middleware.ts.
 *
 * Logging: none. Orchestrators probe at high frequency; a success log
 * would flood worker logs.
 */

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return Response.json({
    status: 'ok',
    service: 'web',
    ts: new Date().toISOString(),
  });
}
