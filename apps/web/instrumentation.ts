/**
 * Phase 3.19: Next.js instrumentation hook.
 *
 * register() runs once per server boot. We validate required startup
 * environment here so the process fails fast with a safe diagnostic
 * before serving any request.
 */

export async function register() {
  const { validateStartupEnv } = await import('./lib/env');
  validateStartupEnv();
}
