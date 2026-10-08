import * as fs from 'node:fs';
import * as path from 'node:path';

export function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const st = fs.statSync(dir);
  if (!st.isDirectory()) {
    throw new Error('not a directory: ' + dir);
  }
}

export function tmpSuffix(): string {
  return '.tmp.' + process.pid + '.' + Date.now();
}

export function atomicRename(fromPath: string, toPath: string): void {
  if (fs.existsSync(toPath)) {
    throw new Error('refusing to overwrite existing artifact: ' + toPath);
  }
  fs.renameSync(fromPath, toPath);
}

export function safeUnlink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    // best-effort
  }
}

export interface ArtifactPaths {
  encrypted: string;
  manifest: string;
  roles: string;
}

export function artifactPaths(dir: string, backupId: string): ArtifactPaths {
  return {
    encrypted: path.join(dir, backupId + '.dump.enc'),
    manifest: path.join(dir, backupId + '.manifest.json'),
    roles: path.join(dir, backupId + '.roles.sql'),
  };
}
