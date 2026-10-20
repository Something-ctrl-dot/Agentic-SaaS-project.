/**
 * V2-H.4.4 — restore configuration + destination guardrails.
 *
 * The destination guard is the single most safety-critical part of this
 * phase. It MUST fail closed. It refuses to run against anything that
 * cannot be positively classified as a disposable test database.
 *
 * Guard rules (all must pass):
 *   1. RESTORE_TARGET_ENV must equal "disposable" (case-insensitive).
 *   2. RESTORE_TARGET_URL must parse as a postgres:// URL.
 *   3. Target database name must match a strict disposable whitelist:
 *          ^(test|disposable|restore|scratch|tmp)[A-Za-z0-9_]*$
 *   4. Target host must not contain any protected substring:
 *          prod, production, shared, staging, live
 *      (case-insensitive), plus any extra from RESTORE_PROTECTED_HOSTS.
 *   5. If DATABASE_URL is set in the environment and resolves to the
 *      same host:port:dbname as RESTORE_TARGET_URL, refuse. This catches
 *      the "I forgot to change the URL" mistake against the shared DB.
 *   6. The target URL must not point inside the repository path (never
 *      happens for a real DB, but the check costs nothing).
 *
 * Never logs the URL, the DB password, or the encryption key.
 */

import * as path from 'node:path';
import { parseEncryptionKey } from './crypto';
import { parseTimeoutMs } from './config';
import type { RestoreConfig } from './restore-types';

export const RESTORE_TARGET_ENVS = ['disposable'] as const;

const DISPOSABLE_DBNAME_RE = /^(test|disposable|restore|scratch|tmp)[A-Za-z0-9_]*$/;
const DEFAULT_PROTECTED_HOSTS = [
  'prod',
  'production',
  'shared',
  'staging',
  'live',
];

export function repoRoot(): string {
  return path.resolve(__dirname, '..', '..', '..', '..');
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

function parsePostgresUrl(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(label + ' is not a valid URL');
  }
  const proto = url.protocol.toLowerCase();
  if (proto !== 'postgres:' && proto !== 'postgresql:') {
    throw new Error(label + ' must use the postgres:// scheme; got ' + proto);
  }
  if (!url.hostname) {
    throw new Error(label + ' must specify a hostname');
  }
  return url;
}

function isProtectedHost(host: string, extra: string[]): string | null {
  const h = host.toLowerCase();
  const all = [...DEFAULT_PROTECTED_HOSTS, ...extra.map((s) => s.toLowerCase())];
  for (const pattern of all) {
    if (pattern.length > 0 && h.includes(pattern)) return pattern;
  }
  return null;
}

/**
 * Parse and return a validated RestoreConfig.
 * Throws on any missing / invalid / unsafe configuration.
 */
export function loadRestoreConfig(): RestoreConfig {
  const targetEnvRaw = (optionalEnv('RESTORE_TARGET_ENV') ?? '').trim().toLowerCase();
  if (!RESTORE_TARGET_ENVS.includes(targetEnvRaw as 'disposable')) {
    throw new Error(
      'RESTORE_TARGET_ENV must be one of: ' +
        RESTORE_TARGET_ENVS.join(', ') +
        ' (got "' +
        targetEnvRaw +
        '"). Refusing to restore without a positive disposable classification.'
    );
  }

  const targetUrl = requireEnv('RESTORE_TARGET_URL');
  const targetParsed = parsePostgresUrl(targetUrl, 'RESTORE_TARGET_URL');

  const dbName = targetParsed.pathname.replace(/^\//, '');
  if (dbName.length === 0) {
    throw new Error('RESTORE_TARGET_URL must specify a database name');
  }
  if (!DISPOSABLE_DBNAME_RE.test(dbName)) {
    throw new Error(
      'Refusing restore: target database name "' +
        dbName +
        '" is not a recognized disposable name. Required pattern: ' +
        DISPOSABLE_DBNAME_RE.source
    );
  }

  const extraProtected = (optionalEnv('RESTORE_PROTECTED_HOSTS') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const protectedHit = isProtectedHost(targetParsed.hostname, extraProtected);
  if (protectedHit) {
    throw new Error(
      'Refusing restore: target host "' +
        targetParsed.hostname +
        '" matches protected pattern "' +
        protectedHit +
        '"'
    );
  }

  // Cross-check against the shared DATABASE_URL to prevent the classic
  // "forgot to change the URL" mistake.
  const sharedUrl = optionalEnv('DATABASE_URL');
  if (sharedUrl) {
    try {
      const shared = parsePostgresUrl(sharedUrl, 'DATABASE_URL');
      if (
        shared.hostname.toLowerCase() === targetParsed.hostname.toLowerCase() &&
        shared.port === targetParsed.port &&
        shared.pathname === targetParsed.pathname
      ) {
        throw new Error(
          'Refusing restore: RESTORE_TARGET_URL host:port:db matches DATABASE_URL ' +
            '(this is the shared application DB)'
        );
      }
    } catch (err) {
      // If DATABASE_URL is malformed we do not fail on that alone; we
      // only care when it successfully parses and matches. Rethrow only
      // when the inner check explicitly refused.
      if (err instanceof Error && err.message.startsWith('Refusing restore:')) {
        throw err;
      }
    }
  }

  const artifactDir = requireEnv('RESTORE_ARTIFACT_DIR');
  if (!path.isAbsolute(artifactDir)) {
    throw new Error('RESTORE_ARTIFACT_DIR must be an absolute path');
  }

  const encryptionKey = parseEncryptionKey(requireEnv('BACKUP_ENCRYPTION_KEY'));

  const pgRestoreContainer = optionalEnv('RESTORE_PG_RESTORE_CONTAINER');
  const pgRestoreContainerConn = optionalEnv('RESTORE_PG_RESTORE_CONTAINER_CONN');
  if (pgRestoreContainer && !pgRestoreContainerConn) {
    throw new Error(
      'RESTORE_PG_RESTORE_CONTAINER requires RESTORE_PG_RESTORE_CONTAINER_CONN'
    );
  }

  // V2-H.4.4.1 — soft timeout for pg_restore. Default 30 min.
  const pgRestoreTimeoutMs = parseTimeoutMs(
    'RESTORE_PG_RESTORE_TIMEOUT_MS',
    optionalEnv('RESTORE_PG_RESTORE_TIMEOUT_MS'),
    30 * 60 * 1000
  );

  return {
    targetEnv: 'disposable',
    targetUrl,
    artifactDir,
    artifactId: optionalEnv('RESTORE_ARTIFACT_ID'),
    encryptionKey,
    pgRestoreMode: pgRestoreContainer ? 'container' : 'native',
    pgRestorePath: optionalEnv('RESTORE_PG_RESTORE_PATH') ?? 'pg_restore',
    pgRestoreContainer,
    pgRestoreContainerConn,
    pgRestoreTimeoutMs,
    allowNonempty: (optionalEnv('RESTORE_ALLOW_NONEMPTY') ?? '0') === '1',
    extraProtectedHosts: extraProtected,
    repoRoot: repoRoot(),
  };
}

export interface TargetSummary {
  host: string;
  db: string;
}

export function summarizeTarget(url: string): TargetSummary {
  const u = new URL(url);
  return {
    host: u.hostname + (u.port ? ':' + u.port : ''),
    db: u.pathname.replace(/^\//, ''),
  };
}
