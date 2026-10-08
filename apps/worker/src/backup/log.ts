/**
 * V2-H.4.3 — safe structured logger for backup tooling.
 * Never prints secrets, connection strings, encryption keys, or URL credentials.
 */

const REDACT_KEYS = new Set([
  'password',
  'pass',
  'secret',
  'key',
  'token',
  'connectionstring',
  'connection_string',
  'databaseurl',
  'database_url',
  'jwt',
  'apikey',
  'api_key',
  'authorization',
]);

function redact(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (REDACT_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
      continue;
    }
    out[k] = redact(v);
  }
  return out;
}

export function log(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown> = {}
): void {
  const payload = {
    ts: new Date().toISOString(),
    level,
    component: 'backup',
    event,
    ...(redact(fields) as Record<string, unknown>),
  };
  const line = JSON.stringify(payload);
  if (level === 'error') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}
