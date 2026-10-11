/**
 * V2-H.4.3 — repository-owned backup CLI.
 *
 * Usage (from apps/worker):
 *   npx ts-node src/scripts/backup.ts           # create a backup
 *   npx ts-node src/scripts/backup.ts --json    # machine-readable success output
 *
 * Required env:
 *   DATABASE_URL_SUPERUSER    — pg_dump --dbname value
 *   BACKUP_PRIMARY_DIR        — absolute path, outside the repo
 *   BACKUP_ENCRYPTION_KEY     — base64 of exactly 32 random bytes
 *
 * Optional env:
 *   BACKUP_SECONDARY_DIR      — absolute path, distinct from primary
 *   BACKUP_SCHEMAS            — comma list, default "app,auth"
 *   BACKUP_INCLUDE_ROLES      — "1" to also capture cluster roles
 *   BACKUP_RETENTION_CLASS    — "daily" | "weekly", default "daily"
 *   PG_DUMP_PATH              — default "pg_dump"
 *   PG_DUMP_CONTAINER         — run pg_dump via docker exec in that container
 *   PG_DUMP_CONTAINER_CONN    — the --dbname value reachable inside that container
 *
 * Invariants:
 *   - never writes inside the repository
 *   - never overwrites an existing backup id
 *   - a backup command that exits 0 leaves exactly one valid published artifact set
 *   - if ANYTHING fails after publishing primary, the primary artifacts are removed
 *   - secondary failure (when BACKUP_SECONDARY_DIR is set) = overall failure
 *   - connection strings, encryption keys, and DB URLs are never logged
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

import { loadBackupConfig, repoRoot } from '../backup/config';
import {
  ensureDir,
  tmpSuffix,
  atomicRename,
  safeUnlink,
  artifactPaths,
} from '../backup/paths';
import { sha256Buffer } from '../backup/checksum';
import { encryptBuffer } from '../backup/crypto';
import { runPgDump, runRolesDump } from '../backup/dump';
import { writeManifest } from '../backup/manifest';
import { copyToSecondary } from '../backup/destination';
import { verifyArtifact } from '../backup/verify';
import { log } from '../backup/log';
import type { BackupManifest } from '../backup/types';

function gitShortCommit(): string {
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: repoRoot(),
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

function listMigrations(migrationsDir: string): string[] {
  if (!fs.existsSync(migrationsDir)) return [];
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort();
}

function backupIdNow(shortCommit: string, cls: string): string {
  const iso = new Date().toISOString();
  const compact = iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return 'bkp-' + compact + '-' + shortCommit + '-' + cls;
}

async function main(): Promise<void> {
  const jsonMode = process.argv.includes('--json');

  const cfg = loadBackupConfig();

  ensureDir(cfg.primaryDir);
  if (cfg.secondaryDir) ensureDir(cfg.secondaryDir);

  const short = gitShortCommit();
  const migs = listMigrations(cfg.migrationsDir);
  const id = backupIdNow(short, cfg.retentionClass);
  const paths = artifactPaths(cfg.primaryDir, id);

  if (fs.existsSync(paths.encrypted) || fs.existsSync(paths.manifest)) {
    throw new Error('backup id collision: ' + id);
  }

  const plainTmp = path.join(cfg.primaryDir, id + '.dump' + tmpSuffix());
  const encTmp = paths.encrypted + tmpSuffix();
  const rolesTmp = paths.roles + tmpSuffix();
  const manifestTmp = paths.manifest + tmpSuffix();

  let encBytes = 0;
  let encSha = '';
  let plainSha = '';
  let plainBytes = 0;
  let rolesInfo: BackupManifest['artifacts']['roles_sql'] = null;
  let publishedPrimary = false;

  try {
    await runPgDump({
      mode: cfg.pgDumpMode,
      pgDumpPath: cfg.pgDumpPath,
      pgDumpContainer: cfg.pgDumpContainer,
      pgDumpContainerConn: cfg.pgDumpContainerConn,
      dbConnection: cfg.dbConnection,
      schemas: cfg.schemas,
      outFile: plainTmp,
      timeoutMs: cfg.pgDumpTimeoutMs,
    });

    const plainBuf = fs.readFileSync(plainTmp);
    plainBytes = plainBuf.length;
    plainSha = sha256Buffer(plainBuf);

    const { blob, iv, tag } = encryptBuffer(plainBuf, cfg.encryptionKey);
    fs.writeFileSync(encTmp, blob, { flag: 'wx' });
    encBytes = blob.length;
    encSha = sha256Buffer(blob);

    if (cfg.includeRoles) {
      await runRolesDump({
        mode: cfg.pgDumpMode,
        pgDumpPath: cfg.pgDumpPath,
        pgDumpContainer: cfg.pgDumpContainer,
        pgDumpContainerConn: cfg.pgDumpContainerConn,
        dbConnection: cfg.dbConnection,
        outFile: rolesTmp,
        timeoutMs: cfg.pgDumpallTimeoutMs,
      });
      const rolesBuf = fs.readFileSync(rolesTmp);
      rolesInfo = {
        filename: path.basename(paths.roles),
        sha256: sha256Buffer(rolesBuf),
        bytes: rolesBuf.length,
      };
    }

    atomicRename(encTmp, paths.encrypted);
    publishedPrimary = true;
    if (rolesInfo) atomicRename(rolesTmp, paths.roles);

    const manifest: BackupManifest = {
      manifest_version: 1,
      backup_id: id,
      created_at: new Date().toISOString(),
      git_commit: short,
      migration_range:
        migs.length > 0
          ? {
              from: migs[0].replace(/\.sql$/, ''),
              to: migs[migs.length - 1].replace(/\.sql$/, ''),
            }
          : null,
      db_engine: 'postgresql',
      db_version: null,
      pgvector_required: true,
      backup_format: 'pg_dump-custom',
      scope: {
        schemas: cfg.schemas,
        include_roles: cfg.includeRoles,
        include_auth: cfg.schemas.indexOf('auth') >= 0,
      },
      retention_class: cfg.retentionClass,
      artifacts: {
        dump_plain: { sha256: plainSha, bytes: plainBytes },
        dump_encrypted: {
          filename: path.basename(paths.encrypted),
          sha256: encSha,
          bytes: encBytes,
          algorithm: 'aes-256-gcm',
          iv_base64: iv.toString('base64'),
          tag_base64: tag.toString('base64'),
        },
        roles_sql: rolesInfo,
      },
    };
    writeManifest(manifestTmp, manifest);
    atomicRename(manifestTmp, paths.manifest);

    const vr = await verifyArtifact(
      paths.encrypted,
      paths.manifest,
      cfg.encryptionKey,
      false
    );
    if (!vr.ok) {
      throw new Error('post-write verify failed: ' + vr.reason);
    }

    if (cfg.secondaryDir) {
      const copied = await copyToSecondary(
        paths.encrypted,
        cfg.secondaryDir,
        encSha
      );
      const mfTarget = path.join(
        cfg.secondaryDir,
        path.basename(paths.manifest)
      );
      if (fs.existsSync(mfTarget)) {
        throw new Error('secondary manifest target exists: ' + mfTarget);
      }
      fs.copyFileSync(paths.manifest, mfTarget);
      if (rolesInfo) {
        const rolesTarget = path.join(cfg.secondaryDir, rolesInfo.filename);
        if (fs.existsSync(rolesTarget)) {
          throw new Error('secondary roles target exists: ' + rolesTarget);
        }
        fs.copyFileSync(paths.roles, rolesTarget);
      }
      log('info', 'secondary.ok', {
        filename: path.basename(copied.path),
        bytes: copied.bytes,
      });
    }
  } catch (err) {
    // V2-H.4.3 — atomicity: if anything failed after the primary was
    // published, remove the published primary artifacts so that "command
    // exit 0" is the ONLY observable state that implies a complete backup.
    if (publishedPrimary) {
      safeUnlink(paths.encrypted);
      safeUnlink(paths.manifest);
      if (rolesInfo) safeUnlink(paths.roles);
      log('warn', 'backup.cleanup_primary_after_failure', {
        backup_id: id,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  } finally {
    safeUnlink(plainTmp);
    safeUnlink(encTmp);
    safeUnlink(rolesTmp);
    safeUnlink(manifestTmp);
  }

  log('info', 'backup.success', {
    backup_id: id,
    bytes_encrypted: encBytes,
    secondary: cfg.secondaryDir ? 'yes' : 'no',
  });

  if (jsonMode) {
    process.stdout.write(
      JSON.stringify({
        backup_id: id,
        encrypted: path.basename(paths.encrypted),
        manifest: path.basename(paths.manifest),
        bytes_encrypted: encBytes,
        sha256_encrypted: encSha,
        secondary: cfg.secondaryDir ? 'yes' : 'no',
      }) + '\n'
    );
  }
  process.exit(0);
}

main().catch((err) => {
  log('error', 'backup.fatal', {
    reason: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
