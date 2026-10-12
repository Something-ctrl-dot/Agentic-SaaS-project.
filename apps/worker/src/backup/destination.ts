/**
 * V2-H.4.3 — primary/secondary destination abstraction.
 * Secondary copy is a distinct failure domain when BACKUP_SECONDARY_DIR is set.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { sha256File } from './checksum';
import { log } from './log';

export interface SecondaryCopyResult {
  path: string;
  sha256: string;
  bytes: number;
}

export async function copyToSecondary(
  primaryPath: string,
  secondaryDir: string,
  expectedSha256: string,
  cleanupRegistry?: string[],
  /**
   * V2-H.4.7B.3.3 - test-only: override the final rename. Never set by
   * production code; only invoked from tests to inject deterministic
   * rename failures. Mirrors the testOnlySpawnOverride convention in
   * spawn-with-timeout.ts.
   */
  testOnlyRenameOverride?: (from: string, to: string) => void
): Promise<SecondaryCopyResult> {
  const filename = path.basename(primaryPath);
  const target = path.join(secondaryDir, filename);
  if (fs.existsSync(target)) {
    throw new Error('secondary target already exists: ' + target);
  }

  const tmp = target + '.tmp.' + process.pid + '.' + Date.now();
  // V2-H.4.7B.3.2 - register the staging tmp BEFORE any I/O so the caller
  // can clean it up if copyFile, sha256File, or renameSync fails.
  if (cleanupRegistry) cleanupRegistry.push(tmp);
  await fs.promises.copyFile(primaryPath, tmp);
  const got = await sha256File(tmp);
  if (got !== expectedSha256) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* best-effort */
    }
    throw new Error('secondary copy checksum mismatch');
  }
  // V2-H.4.7B.3.3 - production default remains fs.renameSync. The
  // optional override exists only to inject deterministic failures in tests.
  if (testOnlyRenameOverride) {
    testOnlyRenameOverride(tmp, target);
  } else {
    fs.renameSync(tmp, target);
  }
  const st = fs.statSync(target);
  log('info', 'secondary.copy.done', { filename, bytes: st.size });
  return { path: target, sha256: got, bytes: st.size };
}

export async function verifySecondary(
  primarySha256: string,
  secondaryDir: string,
  filename: string
): Promise<{ present: boolean; matches: boolean }> {
  const target = path.join(secondaryDir, filename);
  if (!fs.existsSync(target)) return { present: false, matches: false };
  const got = await sha256File(target);
  return { present: true, matches: got === primarySha256 };
}
