/**
 * Phase 3.19: worker startup environment validation.
 *
 * Called once at worker boot, before NativeConnection.connect(). Fail-fast
 * on missing required variables. Never prints values.
 *
 * Pure function. No module-load side effects. No imports.
 *
 * Required:
 *   DATABASE_URL
 *   DATABASE_URL_DISPATCHER
 *
 * Everything else (TEMPORAL_ADDRESS, TASK_QUEUE, provider keys, SearXNG,
 * verification thresholds) is either optional with a safe default or
 * feature-scoped, and is intentionally not validated here.
 */

const REQUIRED_VARS = [
  'DATABASE_URL',
  'DATABASE_URL_DISPATCHER',
] as const;

export function validateWorkerStartupEnv(
  env: NodeJS.ProcessEnv = process.env
): void {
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
