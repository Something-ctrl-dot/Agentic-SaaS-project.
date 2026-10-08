/**
 * V2-H.4.3 — retention policy.
 *   daily  : keep 7
 *   weekly : keep 4
 * Never deletes the newest valid backup regardless of class.
 * Never deletes anything outside the configured directory.
 * Malformed manifests are skipped, not deleted.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readManifest } from './manifest';
import type { BackupManifest, RetentionClass, RetentionPlan } from './types';

export const RETENTION_POLICY: Record<RetentionClass, number> = {
  daily: 7,
  weekly: 4,
};

const ARTIFACT_SUFFIXES = ['.dump.enc', '.manifest.json', '.roles.sql'] as const;

export async function computeRetentionPlan(
  primaryDir: string
): Promise<RetentionPlan> {
  if (!fs.existsSync(primaryDir)) {
    throw new Error('primary dir does not exist: ' + primaryDir);
  }
  const entries = fs.readdirSync(primaryDir);
  const manifests: BackupManifest[] = [];
  const malformed: string[] = [];

  for (const name of entries) {
    if (!name.endsWith('.manifest.json')) continue;
    const full = path.join(primaryDir, name);
    try {
      const m = readManifest(full);
      const encPath = path.join(primaryDir, m.artifacts.dump_encrypted.filename);
      if (!fs.existsSync(encPath)) {
        throw new Error('referenced artifact missing: ' + encPath);
      }
      manifests.push(m);
    } catch {
      malformed.push(name);
    }
  }

  if (manifests.length === 0) {
    return { keep: [], delete: [], skipped_malformed: malformed };
  }

  // Newest first by created_at.
  manifests.sort((a, b) =>
    a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0
  );

  const newest = manifests[0];
  const keepSet = new Set<string>([newest.backup_id]);
  const deleteSet = new Set<string>();

  for (const cls of ['daily', 'weekly'] as const) {
    const inClass = manifests.filter((m) => m.retention_class === cls);
    const limit = RETENTION_POLICY[cls];
    for (let i = 0; i < inClass.length; i++) {
      const m = inClass[i];
      if (i < limit) keepSet.add(m.backup_id);
      else if (!keepSet.has(m.backup_id)) deleteSet.add(m.backup_id);
    }
  }

  return {
    keep: Array.from(keepSet).sort(),
    delete: Array.from(deleteSet).sort(),
    skipped_malformed: malformed.sort(),
  };
}

export interface ApplyRetentionResult {
  deleted: string[];
  missing: string[];
}

export async function applyRetention(
  primaryDir: string,
  secondaryDir: string | null,
  plan: RetentionPlan,
  dryRun: boolean
): Promise<ApplyRetentionResult> {
  const deleted: string[] = [];
  const missing: string[] = [];

  for (const id of plan.delete) {
    let anyFound = false;
    for (const suffix of ARTIFACT_SUFFIXES) {
      const p = path.join(primaryDir, id + suffix);
      if (fs.existsSync(p)) {
        anyFound = true;
        if (!dryRun) fs.unlinkSync(p);
      }
    }
    if (!anyFound) missing.push(id);

    if (secondaryDir) {
      for (const suffix of ARTIFACT_SUFFIXES) {
        const p = path.join(secondaryDir, id + suffix);
        if (fs.existsSync(p) && !dryRun) fs.unlinkSync(p);
      }
    }
    deleted.push(id);
  }

  return { deleted, missing };
}
