import * as fs from 'node:fs';
import type { BackupManifest } from './types';

export function writeManifest(p: string, m: BackupManifest): void {
  fs.writeFileSync(p, JSON.stringify(m, null, 2) + '\n', { flag: 'wx' });
}

export function readManifest(p: string): BackupManifest {
  const raw = fs.readFileSync(p, 'utf8');
  const obj = JSON.parse(raw) as unknown;
  assertManifestShape(obj);
  return obj;
}

function assertManifestShape(obj: unknown): asserts obj is BackupManifest {
  if (!obj || typeof obj !== 'object') throw new Error('manifest not an object');
  const m = obj as Record<string, unknown>;
  if (m.manifest_version !== 1) throw new Error('unsupported manifest_version');
  for (const k of [
    'backup_id',
    'created_at',
    'git_commit',
    'db_engine',
    'backup_format',
    'retention_class',
  ]) {
    if (typeof m[k] !== 'string') throw new Error('manifest missing string field: ' + k);
  }
  if (m.db_engine !== 'postgresql') throw new Error('unexpected db_engine');
  if (m.backup_format !== 'pg_dump-custom') throw new Error('unexpected backup_format');
  const scope = m.scope as Record<string, unknown> | undefined;
  if (!scope || !Array.isArray(scope.schemas)) throw new Error('manifest missing scope.schemas');
  if (typeof scope.include_roles !== 'boolean') throw new Error('manifest missing scope.include_roles');
  if (typeof scope.include_auth !== 'boolean') throw new Error('manifest missing scope.include_auth');
  const art = m.artifacts as Record<string, unknown> | undefined;
  if (!art) throw new Error('manifest missing artifacts');
  const plain = art.dump_plain as Record<string, unknown> | undefined;
  const enc = art.dump_encrypted as Record<string, unknown> | undefined;
  if (!plain || typeof plain.sha256 !== 'string' || typeof plain.bytes !== 'number') {
    throw new Error('manifest missing artifacts.dump_plain');
  }
  if (
    !enc ||
    typeof enc.filename !== 'string' ||
    typeof enc.sha256 !== 'string' ||
    typeof enc.bytes !== 'number' ||
    typeof enc.iv_base64 !== 'string' ||
    typeof enc.tag_base64 !== 'string' ||
    enc.algorithm !== 'aes-256-gcm'
  ) {
    throw new Error('manifest missing or malformed artifacts.dump_encrypted');
  }
}

export function manifestFilenameForBackupId(backupId: string): string {
  return backupId + '.manifest.json';
}

export function encryptedFilenameForBackupId(backupId: string): string {
  return backupId + '.dump.enc';
}
