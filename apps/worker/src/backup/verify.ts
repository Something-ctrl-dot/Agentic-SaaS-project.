/**
 * V2-H.4.3 — verify one backup artifact (encrypted) against its manifest.
 * Default: SHA-256 of encrypted file + size.
 * Deep:    additionally decrypt and check plaintext SHA-256.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { sha256Buffer, sha256File } from './checksum';
import { decryptBlob } from './crypto';
import { readManifest } from './manifest';
import type { BackupManifest, VerifyResult } from './types';

export async function verifyArtifact(
  encryptedPath: string,
  manifestPath: string,
  encryptionKey: Buffer,
  deep: boolean
): Promise<VerifyResult> {
  let manifest: BackupManifest;
  try {
    manifest = readManifest(manifestPath);
  } catch (err) {
    return {
      ok: false,
      reason:
        'manifest read/validate failed: ' +
        (err instanceof Error ? err.message : String(err)),
      manifest: null,
    };
  }

  const expectName = manifest.artifacts.dump_encrypted.filename;
  if (path.basename(encryptedPath) !== expectName) {
    return {
      ok: false,
      reason:
        'artifact filename does not match manifest: expected ' +
        expectName +
        ' got ' +
        path.basename(encryptedPath),
      manifest,
    };
  }

  if (!fs.existsSync(encryptedPath)) {
    return { ok: false, reason: 'artifact missing: ' + encryptedPath, manifest };
  }

  const st = fs.statSync(encryptedPath);
  if (st.size !== manifest.artifacts.dump_encrypted.bytes) {
    return {
      ok: false,
      reason:
        'size mismatch: manifest=' +
        manifest.artifacts.dump_encrypted.bytes +
        ' file=' +
        st.size,
      manifest,
    };
  }

  const got = await sha256File(encryptedPath);
  if (got !== manifest.artifacts.dump_encrypted.sha256) {
    return { ok: false, reason: 'encrypted SHA-256 mismatch', manifest };
  }

  if (deep) {
    try {
      const blob = fs.readFileSync(encryptedPath);
      const plain = decryptBlob(blob, encryptionKey);
      const plainGot = sha256Buffer(plain);
      if (plainGot !== manifest.artifacts.dump_plain.sha256) {
        return { ok: false, reason: 'plaintext SHA-256 mismatch', manifest };
      }
    } catch (err) {
      return {
        ok: false,
        reason:
          'deep verify failed: ' +
          (err instanceof Error ? err.message : String(err)),
        manifest,
      };
    }
  }

  return { ok: true, reason: null, manifest };
}
