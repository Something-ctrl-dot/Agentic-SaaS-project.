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
import { performance } from 'node:perf_hooks';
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

class BackupAttemptTimeoutError extends Error {
  readonly code = 'ATTEMPT_TIMEOUT' as const;
  constructor(message: string) {
    super(message);
    this.name = 'BackupAttemptTimeoutError';
  }
}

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

  // V2-H.4.7B.3.1 - track secondary artifacts (staging + published)
  // so a failed attempt cannot leave inconsistent state on the secondary.
  const secondaryArtifacts: string[] = [];

  // V2-H.4.7B.3 — monotonic end-to-end attempt deadline.
  const attemptDeadlineMs = cfg.attemptTimeoutMs;
  const attemptStartMs = performance.now();
  const remainingAttemptMs = (): number =>
    attemptDeadlineMs - (performance.now() - attemptStartMs);
  const assertAttemptAlive = (stageName: string): void => {
    if (remainingAttemptMs() <= 0) {
      throw new BackupAttemptTimeoutError(
        'Backup attempt deadline exceeded (' +
          attemptDeadlineMs +
          'ms) before ' +
          stageName
      );
    }
  };

  try {
    assertAttemptAlive('primary pg_dump');
    try {
      await runPgDump({
        mode: cfg.pgDumpMode,
        pgDumpPath: cfg.pgDumpPath,
        pgDumpContainer: cfg.pgDumpContainer,
        pgDumpContainerConn: cfg.pgDumpContainerConn,
        dbConnection: cfg.dbConnection,
        schemas: cfg.schemas,
        outFile: plainTmp,
        timeoutMs: Math.min(
          cfg.pgDumpTimeoutMs,
          Math.max(1, Math.floor(remainingAttemptMs()))
        ),
      });
    } catch (err) {
      if (remainingAttemptMs() <= 0) {
        throw new BackupAttemptTimeoutError(
          'Backup attempt deadline exceeded (' +
            attemptDeadlineMs +
            'ms) during primary pg_dump'
        );
      }
      throw err;
    }

    assertAttemptAlive('encryption');
    const plainBuf = fs.readFileSync(plainTmp);
    plainBytes = plainBuf.length;
    plainSha = sha256Buffer(plainBuf);

    const { blob, iv, tag } = encryptBuffer(plainBuf, cfg.encryptionKey);
    fs.writeFileSync(encTmp, blob, { flag: 'wx' });
    encBytes = blob.length;
    encSha = sha256Buffer(blob);

    if (cfg.includeRoles) {
      assertAttemptAlive('roles dump');
      try {
        await runRolesDump({
          mode: cfg.pgDumpMode,
          pgDumpPath: cfg.pgDumpPath,
          pgDumpContainer: cfg.pgDumpContainer,
          pgDumpContainerConn: cfg.pgDumpContainerConn,
          dbConnection: cfg.dbConnection,
          outFile: rolesTmp,
          timeoutMs: Math.min(
            cfg.pgDumpallTimeoutMs,
            Math.max(1, Math.floor(remainingAttemptMs()))
          ),
        });
      } catch (err) {
        if (remainingAttemptMs() <= 0) {
          throw new BackupAttemptTimeoutError(
            'Backup attempt deadline exceeded (' +
              attemptDeadlineMs +
              'ms) during roles dump'
          );
        }
        throw err;
      }
      const rolesBuf = fs.readFileSync(rolesTmp);
      rolesInfo = {
        filename: path.basename(paths.roles),
        sha256: sha256Buffer(rolesBuf),
        bytes: rolesBuf.length,
      };
    }

    assertAttemptAlive('primary artifact publication');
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
    assertAttemptAlive('manifest write');
    writeManifest(manifestTmp, manifest);

    assertAttemptAlive('post-write verification');
    // V2-H.4.7B.3.1 - verify against the staged manifest, not a published one.
    const vr = await verifyArtifact(
      paths.encrypted,
      manifestTmp,
      cfg.encryptionKey,
      false
    );
    if (!vr.ok) {
      throw new Error('post-write verify failed: ' + vr.reason);
    }

    assertAttemptAlive('secondary copy');
    if (cfg.secondaryDir) {
      const copied = await copyToSecondary(
        paths.encrypted,
        cfg.secondaryDir,
        encSha,
        secondaryArtifacts
      );
      // V2-H.4.7B.3.1 - track published secondary artifact for cleanup.
      secondaryArtifacts.push(copied.path);

      const mfTarget = path.join(
        cfg.secondaryDir,
        path.basename(paths.manifest)
      );
      if (fs.existsSync(mfTarget)) {
        throw new Error('secondary manifest target exists: ' + mfTarget);
      }
      // V2-H.4.7B.3.1 - stage then publish atomically. The final rename is
      // gated by a monotonic-deadline check so an expired attempt cannot
      // leak a secondary manifest.
      const mfStagingTmp = mfTarget + '.tmp.' + process.pid + '.' + Date.now();
      secondaryArtifacts.push(mfStagingTmp);
      fs.copyFileSync(manifestTmp, mfStagingTmp);
      assertAttemptAlive('secondary manifest publication');
      fs.renameSync(mfStagingTmp, mfTarget);
      secondaryArtifacts.push(mfTarget);

      if (rolesInfo) {
        const rolesTarget = path.join(cfg.secondaryDir, rolesInfo.filename);
        if (fs.existsSync(rolesTarget)) {
          throw new Error('secondary roles target exists: ' + rolesTarget);
        }
        const rolesStagingTmp = rolesTarget + '.tmp.' + process.pid + '.' + Date.now();
        secondaryArtifacts.push(rolesStagingTmp);
        fs.copyFileSync(paths.roles, rolesStagingTmp);
        assertAttemptAlive('secondary roles publication');
        fs.renameSync(rolesStagingTmp, rolesTarget);
        secondaryArtifacts.push(rolesTarget);
      }
      log('info', 'secondary.ok', {
        filename: path.basename(copied.path),
        bytes: copied.bytes,
      });
    }

    // V2-H.4.7B.3.1 - success manifest published LAST, after all required
    // verification and secondary-copy work has completed and the deadline
    // is still live. This is what makes exit-0 the only state that implies
    // a complete backup.
    assertAttemptAlive('manifest publication');
    atomicRename(manifestTmp, paths.manifest);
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
    // V2-H.4.7B.3.1 - also remove any secondary artifacts (staging or
    // published) so a failed attempt cannot leave inconsistent state.
    for (const secondaryPath of secondaryArtifacts) {
      const existedBefore = fs.existsSync(secondaryPath);
      safeUnlink(secondaryPath);
      if (existedBefore && fs.existsSync(secondaryPath)) {
        try {
          log('warn', 'backup.secondary_cleanup_failed', {
            backup_id: id,
            artifact: path.basename(secondaryPath),
          });
        } catch {
          // log() must not mask the original backup error
        }
      }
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
