/**
 * V2-H.4.3 — backup health report.
 * Reads the newest valid manifest in the primary dir, verifies its checksum,
 * optionally checks the secondary copy, and reports freshness.
 *
 * Freshness threshold is configurable (BACKUP_HEALTH_MAX_AGE_SECONDS).
 * No hardcoded business SLO is embedded here.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readManifest } from './manifest';
import { sha256File } from './checksum';
import { verifySecondary } from './destination';
import type { BackupManifest, HealthLastBackup, HealthReport } from './types';

export interface HealthOptions {
  primaryDir: string;
  secondaryDir: string | null;
  maxAgeSeconds: number;
}

export async function computeHealth(opts: HealthOptions): Promise<HealthReport> {
  const issues: string[] = [];

  if (!fs.existsSync(opts.primaryDir)) {
    return {
      status: 'unhealthy',
      last_backup: null,
      issues: ['primary dir does not exist'],
    };
  }

  const entries = fs.readdirSync(opts.primaryDir);
  const manifests: BackupManifest[] = [];

  for (const name of entries) {
    if (!name.endsWith('.manifest.json')) continue;
    try {
      manifests.push(readManifest(path.join(opts.primaryDir, name)));
    } catch {
      // skip malformed
    }
  }

  if (manifests.length === 0) {
    return {
      status: 'no-backups',
      last_backup: null,
      issues: ['no valid manifests in primary'],
    };
  }

  manifests.sort((a, b) =>
    a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0
  );
  const latest = manifests[0];
  const encPath = path.join(opts.primaryDir, latest.artifacts.dump_encrypted.filename);
  const primaryPresent = fs.existsSync(encPath);

  let checksumValid = false;
  if (primaryPresent) {
    try {
      checksumValid =
        (await sha256File(encPath)) === latest.artifacts.dump_encrypted.sha256;
    } catch {
      checksumValid = false;
    }
  }

  let secondaryPresent = false;
  let secondaryMatches = false;
  if (opts.secondaryDir) {
    const r = await verifySecondary(
      latest.artifacts.dump_encrypted.sha256,
      opts.secondaryDir,
      latest.artifacts.dump_encrypted.filename
    );
    secondaryPresent = r.present;
    secondaryMatches = r.matches;
  }

  const ageSeconds = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(latest.created_at)) / 1000)
  );

  const last: HealthLastBackup = {
    backup_id: latest.backup_id,
    created_at: latest.created_at,
    retention_class: latest.retention_class,
    bytes_encrypted: latest.artifacts.dump_encrypted.bytes,
    sha256_encrypted: latest.artifacts.dump_encrypted.sha256,
    primary_present: primaryPresent,
    secondary_present: secondaryPresent,
    secondary_matches: secondaryMatches,
    checksum_valid: checksumValid,
    age_seconds: ageSeconds,
  };

  let status: HealthReport['status'] = 'healthy';

  if (!primaryPresent) {
    issues.push('primary artifact missing');
    status = 'unhealthy';
  }
  if (!checksumValid) {
    issues.push('primary checksum invalid');
    status = 'unhealthy';
  }
  if (opts.secondaryDir) {
    if (!secondaryPresent) {
      issues.push('secondary artifact missing');
      if (status !== 'unhealthy') status = 'degraded';
    } else if (!secondaryMatches) {
      issues.push('secondary checksum mismatch');
      status = 'unhealthy';
    }
  }
  if (ageSeconds > opts.maxAgeSeconds) {
    issues.push(
      'latest backup age ' +
        ageSeconds +
        's exceeds max ' +
        opts.maxAgeSeconds +
        's'
    );
    if (status !== 'unhealthy') status = 'degraded';
  }

  return { status, last_backup: last, issues };
}

export function parseMaxAgeSeconds(raw: string | undefined): number {
  const defaultSeconds = 48 * 3600; // 48h technical default
  if (!raw) return defaultSeconds;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error('BACKUP_HEALTH_MAX_AGE_SECONDS must be a positive number');
  }
  return Math.floor(n);
}
