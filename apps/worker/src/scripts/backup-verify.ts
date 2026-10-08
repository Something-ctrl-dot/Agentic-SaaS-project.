/**
 * V2-H.4.3 — verify a backup artifact against its manifest.
 *
 * Usage (from apps/worker):
 *   npx ts-node src/scripts/backup-verify.ts [--id <backup-id>] [--deep] [--json]
 *
 * Without --id, verifies the newest manifest in BACKUP_PRIMARY_DIR.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadBackupConfig } from '../backup/config';
import { verifyArtifact } from '../backup/verify';
import { readManifest } from '../backup/manifest';
import { log } from '../backup/log';

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function main(): Promise<void> {
  const jsonMode = process.argv.includes('--json');
  const deep = process.argv.includes('--deep');
  const idArg = argValue('--id');

  const cfg = loadBackupConfig();

  let manifestPath: string;
  if (idArg) {
    manifestPath = path.join(cfg.primaryDir, idArg + '.manifest.json');
  } else {
    // Newest manifest by created_at
    const entries = fs
      .readdirSync(cfg.primaryDir)
      .filter((n) => n.endsWith('.manifest.json'));
    if (entries.length === 0) {
      throw new Error('no manifests in ' + cfg.primaryDir);
    }
    let best: { p: string; t: string } | null = null;
    for (const n of entries) {
      const p = path.join(cfg.primaryDir, n);
      try {
        const m = readManifest(p);
        if (!best || m.created_at > best.t) best = { p, t: m.created_at };
      } catch {
        // skip
      }
    }
    if (!best) throw new Error('no valid manifests in ' + cfg.primaryDir);
    manifestPath = best.p;
  }

  const manifest = readManifest(manifestPath);
  const encPath = path.join(
    cfg.primaryDir,
    manifest.artifacts.dump_encrypted.filename
  );

  const res = await verifyArtifact(encPath, manifestPath, cfg.encryptionKey, deep);

  if (jsonMode) {
    process.stdout.write(
      JSON.stringify({
        ok: res.ok,
        reason: res.reason,
        deep,
        backup_id: manifest.backup_id,
        encrypted: path.basename(encPath),
      }) + '\n'
    );
  } else {
    log(res.ok ? 'info' : 'error', 'verify.result', {
      ok: res.ok,
      backup_id: manifest.backup_id,
      deep,
      reason: res.reason,
    });
  }
  process.exit(res.ok ? 0 : 1);
}

main().catch((err) => {
  log('error', 'verify.fatal', {
    reason: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
