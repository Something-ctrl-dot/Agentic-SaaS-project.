/**
 * V2-H.4.3 — configuration parsing for backup tooling.
 * Reads env vars; never logs their values; refuses obviously unsafe paths.
 */

import * as path from 'node:path';
import { parseEncryptionKey } from './crypto';
import type { BackupConfig, RetentionClass } from './types';

export function repoRoot(): string {
  // apps/worker/src/backup/config.ts  ->  repo root
  return path.resolve(__dirname, '..', '..', '..', '..');
}

export function isInside(child: string, parent: string): boolean {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  if (c === p) return true;
  return c.startsWith(p + path.sep);
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || v.length === 0) {
    throw new Error('missing required environment variable: ' + name);
  }
  return v;
}

function optionalEnv(name: string): string | null {
  const v = process.env[name];
  return v && v.length > 0 ? v : null;
}

function requireAbsDir(name: string, value: string): string {
  if (!path.isAbsolute(value)) {
    throw new Error(name + ' must be an absolute path; got: ' + value);
  }
  if (isInside(value, repoRoot())) {
    throw new Error(
      name + ' must not be inside the repository working tree: ' + value
    );
  }
  return value;
}

function parseSchemas(raw: string): string[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new Error('BACKUP_SCHEMAS must list at least one schema');
  }
  for (const s of parts) {
    if (!/^[a-z_][a-z0-9_]*$/.test(s)) {
      throw new Error('invalid schema name in BACKUP_SCHEMAS: ' + s);
    }
  }
  return parts;
}

// V2-H.4.7B.0.1 — Node's setTimeout uses a signed int32 for the delay.
// Values above this are clamped to 1 ms by Node itself, silently
// truncating the intended timeout.
const MAX_SAFE_TIMEOUT_MS = 2147483647;

// Strict: digits only. Rejects "1e3", "0x10", " 42 ", "007abc", "1.5", etc.
const POSITIVE_INT_RE = /^[0-9]+$/;

export function parseTimeoutMs(name: string, raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  if (!POSITIVE_INT_RE.test(raw)) {
    throw new Error(name + " must be a positive integer (digits only); got: " + raw);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(name + " must be a positive integer; got: " + raw);
  }
  if (n > MAX_SAFE_TIMEOUT_MS) {
    throw new Error(
      name + " exceeds the maximum supported timer value of " + MAX_SAFE_TIMEOUT_MS + " ms; got: " + raw
    );
  }
  return n;
}
function parseRetentionClass(raw: string | null): RetentionClass {
  const v = (raw ?? 'daily').toLowerCase();
  if (v !== 'daily' && v !== 'weekly') {
    throw new Error('BACKUP_RETENTION_CLASS must be "daily" or "weekly"');
  }
  return v;
}

export interface ParsedEnvForBackup extends BackupConfig {
  pgDumpPath: string;
}

export function loadBackupConfig(): ParsedEnvForBackup {
  const dbConnection = requireEnv('DATABASE_URL_SUPERUSER');
  const primaryDir = requireAbsDir('BACKUP_PRIMARY_DIR', requireEnv('BACKUP_PRIMARY_DIR'));
  const secondaryRaw = optionalEnv('BACKUP_SECONDARY_DIR');
  const secondaryDir = secondaryRaw
    ? requireAbsDir('BACKUP_SECONDARY_DIR', secondaryRaw)
    : null;
  if (secondaryDir && secondaryDir === primaryDir) {
    throw new Error(
      'BACKUP_SECONDARY_DIR must differ from BACKUP_PRIMARY_DIR (two trust domains)'
    );
  }
  const keyBase64 = requireEnv('BACKUP_ENCRYPTION_KEY');
  const encryptionKey = parseEncryptionKey(keyBase64);
  const schemas = parseSchemas(optionalEnv('BACKUP_SCHEMAS') ?? 'app,auth');
  const includeRoles = (optionalEnv('BACKUP_INCLUDE_ROLES') ?? '0') === '1';
  const retentionClass = parseRetentionClass(optionalEnv('BACKUP_RETENTION_CLASS'));
  // V2-H.4.7B.0 — soft timeout for pg_dump. Provisional default of 30 min;
  // not an RPO guarantee. Override via BACKUP_PG_DUMP_TIMEOUT_MS.
  const pgDumpTimeoutMs = parseTimeoutMs(
    "BACKUP_PG_DUMP_TIMEOUT_MS",
    optionalEnv("BACKUP_PG_DUMP_TIMEOUT_MS"),
    30 * 60 * 1000
  );
  // V2-H.4.7B.2 — soft timeout for pg_dumpall (roles-only). Provisional 30 min.
  const pgDumpallTimeoutMs = parseTimeoutMs(
    "BACKUP_PG_DUMPALL_TIMEOUT_MS",
    optionalEnv("BACKUP_PG_DUMPALL_TIMEOUT_MS"),
    30 * 60 * 1000
  );
  // V2-H.4.7B.3 — overall end-to-end backup attempt deadline. Provisional
  // 90 min default; not an RPO/RTO guarantee. Override via BACKUP_ATTEMPT_TIMEOUT_MS.
  const attemptTimeoutMs = parseTimeoutMs(
    "BACKUP_ATTEMPT_TIMEOUT_MS",
    optionalEnv("BACKUP_ATTEMPT_TIMEOUT_MS"),
    90 * 60 * 1000
  );
  const migrationsDir = path.join(
    repoRoot(),
    'packages',
    'database',
    'migrations'
  );

  const container = optionalEnv('PG_DUMP_CONTAINER');
  const containerConn = optionalEnv('PG_DUMP_CONTAINER_CONN');
  if (container && !containerConn) {
    throw new Error(
      'PG_DUMP_CONTAINER requires PG_DUMP_CONTAINER_CONN (a pg_dump --dbname value reachable from inside that container)'
    );
  }
  const pgDumpPath = optionalEnv('PG_DUMP_PATH') ?? 'pg_dump';

  return {
    primaryDir,
    secondaryDir,
    encryptionKey,
    schemas,
    includeRoles,
    retentionClass,
    migrationsDir,
    dbConnection,
    pgDumpMode: container ? 'container' : 'native',
    pgDumpContainer: container,
    pgDumpContainerConn: containerConn,
    pgDumpPath,
    pgDumpTimeoutMs,
    pgDumpallTimeoutMs,
    attemptTimeoutMs,
  };
}
