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
  expectedSha256: string
): Promise<SecondaryCopyResult> {
  const filename = path.basename(primaryPath);
  const target = path.join(secondaryDir, filename);
  if (fs.existsSync(target)) {
    throw new Error('secondary target already exists: ' + target);
  }

  const tmp = target + '.tmp.' + process.pid + '.' + Date.now();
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
  fs.renameSync(tmp, target);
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
