/**
 * V2-H.4.4 — restore engine.
 *
 * Pipeline (fail-closed at every step):
 *   1. load config (guardrails already enforced)
 *   2. locate + preflight manifest + encrypted artifact
 *   3. connect to target, refuse if non-empty (unless RESTORE_ALLOW_NONEMPTY=1)
 *   4. decrypt to a temp path outside the repo
 *   5. provision vector extension if required
 *   6. pg_restore into the target
 *   7. remove the temp plaintext
 *   8. run post-restore validations
 *   9. return a structured RestoreReport
 *
 * No Temporal calls. No outbox reconciliation. No shared DB access.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { spawnWithTimeout } from './spawn-with-timeout';
import { Pool } from 'pg';

import { log } from './log';
import { readManifest } from './manifest';
import { verifyArtifact } from './verify';
import { sha256Buffer } from './checksum';
import { decryptBlob } from './crypto';
import { summarizeTarget } from './restore-config';
import {
  probeTargetNonempty,
  runValidations,
  collectFailureReasons,
  type FixtureCounts,
} from './restore-validate';
import type {
  RestoreConfig,
  RestoreReport,
  StepResult,
} from './restore-types';
import type { BackupManifest } from './types';

/**
 * TEST-ONLY: replacement hooks for target-DB-touching operations in runRestore.
 * Production callers MUST leave this undefined in RunRestoreOptions.
 * When undefined, defaultTargetOps() reproduces the exact original behavior.
 */
export interface RestoreTargetOps {
  probe(): Promise<{ nonempty: boolean; reason: string }>;
  ensureVector(): Promise<void>;
  runValidations(): Promise<StepResult[]>;
}

export interface RunRestoreOptions {
  fixtureCounts?: FixtureCounts;
  migrationsDir: string;
  /** TEST-ONLY: replace target-DB operations. See RestoreTargetOps. */
  testOnlyTargetOps?: RestoreTargetOps;
}

const MAX_STDERR_BYTES = 8192;

interface Located {
  manifestPath: string;
  encryptedPath: string;
  manifest: BackupManifest;
}

function locateArtifacts(dir: string, artifactId: string | null): Located {
  if (!fs.existsSync(dir)) {
    throw new Error('artifact directory does not exist: ' + dir);
  }
  const entries = fs.readdirSync(dir).filter((f) => f.endsWith('.manifest.json'));
  if (entries.length === 0) {
    throw new Error('no manifests in ' + dir);
  }

  if (artifactId) {
    const manifestPath = path.join(dir, artifactId + '.manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error('manifest not found for id ' + artifactId);
    }
    const manifest = readManifest(manifestPath);
    return {
      manifestPath,
      encryptedPath: path.join(dir, manifest.artifacts.dump_encrypted.filename),
      manifest,
    };
  }

  let best: { p: string; t: string } | null = null;
  for (const n of entries) {
    const p = path.join(dir, n);
    try {
      const m = readManifest(p);
      if (!best || m.created_at > best.t) best = { p, t: m.created_at };
    } catch {
      // skip malformed
    }
  }
  if (!best) throw new Error('no valid manifests in ' + dir);
  const manifest = readManifest(best.p);
  return {
    manifestPath: best.p,
    encryptedPath: path.join(dir, manifest.artifacts.dump_encrypted.filename),
    manifest,
  };
}

async function ensureVectorExtension(targetUrl: string): Promise<void> {
  const pool = new Pool({ connectionString: targetUrl, max: 1 });
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
  } finally {
    await pool.end();
  }
}

// Exported for offline unit tests; internal to the restore engine.
export function pgRestoreInvocation(
  cfg: RestoreConfig,
  plainPath: string,
  targetUrl: string
): { cmd: string; args: string[]; useStdin: boolean } {
  const common = ['--no-owner', '--no-privileges', '--clean', '--if-exists'];

  if (cfg.pgRestoreMode === 'native') {
    return {
      cmd: cfg.pgRestorePath,
      args: [...common, '--dbname=' + targetUrl, plainPath],
      useStdin: false,
    };
  }
  if (!cfg.pgRestoreContainer) {
    throw new Error('container mode requires RESTORE_PG_RESTORE_CONTAINER');
  }
  if (!cfg.pgRestoreContainerConn) {
    throw new Error('container mode requires RESTORE_PG_RESTORE_CONTAINER_CONN');
  }
  return {
    cmd: 'docker',
    // pg_restore reads from stdin when NO filename argument is given.
    // Passing "-" as a positional argument is treated by PostgreSQL as a
    // literal filename, not as stdin. So we intentionally omit it here.
    args: [
      'exec',
      '-i',
      cfg.pgRestoreContainer,
      cfg.pgRestorePath,
      ...common,
      '--dbname=' + cfg.pgRestoreContainerConn,
    ],
    useStdin: true,
  };
}

// Exported for offline unit tests; internal to the restore engine.
export async function runPgRestore(
  cfg: RestoreConfig,
  plainPath: string,
  targetUrl: string
): Promise<void> {
  const { cmd, args, useStdin } = pgRestoreInvocation(cfg, plainPath, targetUrl);

  log('info', 'restore.pg_restore.start', {
    mode: cfg.pgRestoreMode,
    timeoutMs: cfg.pgRestoreTimeoutMs,
  });

  let stderr = '';
  let result;
  try {
    result = await spawnWithTimeout({
      cmd,
      args,
      timeoutMs: cfg.pgRestoreTimeoutMs,
      graceMs: 5000,
      killConfirmMs: 2000,
      stdinFromFile: useStdin ? plainPath : undefined,
      onStderr: (chunk) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR_BYTES);
      },
      onTimeout: (kind) => {
        log('warn', 'restore.pg_restore.timeout.' + kind, {
          timeoutMs: cfg.pgRestoreTimeoutMs,
        });
      },
    });
  } catch (err) {
    throw new Error(
      'pg_restore spawn failed: ' +
        (err instanceof Error ? err.message : String(err))
    );
  }

  if (result.terminationUnconfirmed) {
    throw new Error(
      'pg_restore termination could not be confirmed after timeout (killConfirmMs exceeded)'
    );
  }

  if (result.timedOut) {
    throw new Error(
      'pg_restore timed out after ' +
        cfg.pgRestoreTimeoutMs +
        'ms' +
        (result.signal ? ' (signal=' + result.signal + ')' : '')
    );
  }

  if (result.code !== 0) {
    throw new Error(
      'pg_restore exited ' +
        (result.signal ? 'signal=' + result.signal : 'code=' + result.code) +
        (stderr ? ' :: ' + stderr : '')
    );
  }

  log('info', 'restore.pg_restore.done', {});
}

function failureReport(
  reportBase: Pick<
    RestoreReport,
    'target_env' | 'target_host' | 'target_db' | 'started_at'
  >,
  steps: StepResult[],
  reason: string,
  backupId: string | null
): RestoreReport {
  return {
    restore_status: 'failed',
    reason,
    ...reportBase,
    backup_id: backupId,
    finished_at: new Date().toISOString(),
    steps,
  };
}

function defaultTargetOps(
  cfg: RestoreConfig,
  opts: RunRestoreOptions,
  manifest: BackupManifest
): RestoreTargetOps {
  return {
    probe: async () => {
      const pool = new Pool({ connectionString: cfg.targetUrl, max: 1 });
      try {
        return await probeTargetNonempty(pool);
      } finally {
        await pool.end();
      }
    },
    ensureVector: () => ensureVectorExtension(cfg.targetUrl),
    runValidations: () =>
      runValidations({
        targetUrl: cfg.targetUrl,
        migrationsDir: opts.migrationsDir,
        fixtureCounts: opts.fixtureCounts,
        includeRoles: manifest.scope.include_roles,
      }),
  };
}

export async function runRestore(
  cfg: RestoreConfig,
  opts: RunRestoreOptions
): Promise<RestoreReport> {
  const startedAt = new Date().toISOString();
  const steps: StepResult[] = [];

  const target = summarizeTarget(cfg.targetUrl);
  const reportBase = {
    target_env: cfg.targetEnv,
    target_host: target.host,
    target_db: target.db,
    started_at: startedAt,
  };

  // preflight: locate
  const locateT0 = Date.now();
  let located: Located;
  try {
    located = locateArtifacts(cfg.artifactDir, cfg.artifactId);
    steps.push({
      name: 'preflight.locate',
      ok: true,
      detail: 'backup_id=' + located.manifest.backup_id,
      duration_ms: Date.now() - locateT0,
    });
  } catch (err) {
    steps.push({
      name: 'preflight.locate',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      duration_ms: Date.now() - locateT0,
    });
    return failureReport(reportBase, steps, 'preflight.locate failed', null);
  }

  const { manifestPath, encryptedPath, manifest } = located;

  // preflight: verify encrypted artifact against manifest
  const verifyT0 = Date.now();
  const vr = await verifyArtifact(
    encryptedPath,
    manifestPath,
    cfg.encryptionKey,
    false
  );
  steps.push({
    name: 'preflight.verify_encrypted',
    ok: vr.ok,
    detail: vr.ok ? 'sha256 + size ok' : String(vr.reason),
    duration_ms: Date.now() - verifyT0,
  });
  if (!vr.ok) {
    return failureReport(
      reportBase,
      steps,
      'preflight.verify_encrypted: ' + vr.reason,
      manifest.backup_id
    );
  }

  const targetOps = opts.testOnlyTargetOps ?? defaultTargetOps(cfg, opts, manifest);

  // probe target
  {
    const t0 = Date.now();
    try {
      const probe = await targetOps.probe();
      if (probe.nonempty && !cfg.allowNonempty) {
        steps.push({
          name: 'target.nonempty',
          ok: false,
          detail:
            probe.reason + ' (set RESTORE_ALLOW_NONEMPTY=1 to override)',
          duration_ms: Date.now() - t0,
        });
        return failureReport(
          reportBase,
          steps,
          'target is non-empty',
          manifest.backup_id
        );
      }
      steps.push({
        name: 'target.nonempty',
        ok: true,
        detail: probe.reason,
        duration_ms: Date.now() - t0,
      });
    } catch (err) {
      steps.push({
        name: 'target.nonempty',
        ok: false,
        detail:
          'could not connect to target: ' +
          (err instanceof Error ? err.message : String(err)),
        duration_ms: Date.now() - t0,
      });
      return failureReport(
        reportBase,
        steps,
        'target not reachable',
        manifest.backup_id
      );
    }
  }

  // vector extension provisioning
  if (manifest.pgvector_required) {
    const t0 = Date.now();
    try {
      await targetOps.ensureVector();
      steps.push({
        name: 'target.vector_extension',
        ok: true,
        detail: 'CREATE EXTENSION IF NOT EXISTS vector',
        duration_ms: Date.now() - t0,
      });
    } catch (err) {
      steps.push({
        name: 'target.vector_extension',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        duration_ms: Date.now() - t0,
      });
      return failureReport(
        reportBase,
        steps,
        'vector extension provisioning failed',
        manifest.backup_id
      );
    }
  }

  // decrypt to temp
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h44-restore-'));
  const plainPath = path.join(tmpDir, manifest.backup_id + '.dump');
  const decryptT0 = Date.now();
  try {
    const blob = fs.readFileSync(encryptedPath);
    const plain = decryptBlob(blob, cfg.encryptionKey);
    const want = manifest.artifacts.dump_plain.sha256;
    const got = sha256Buffer(plain);
    if (want !== got) {
      throw new Error('plaintext sha256 mismatch after decrypt');
    }
    fs.writeFileSync(plainPath, plain, { flag: 'wx' });
    steps.push({
      name: 'decrypt',
      ok: true,
      detail: 'bytes=' + plain.length,
      duration_ms: Date.now() - decryptT0,
    });
  } catch (err) {
    steps.push({
      name: 'decrypt',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      duration_ms: Date.now() - decryptT0,
    });
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return failureReport(
      reportBase,
      steps,
      'decrypt failed',
      manifest.backup_id
    );
  }

  // pg_restore
  try {
    const t0 = Date.now();
    await runPgRestore(cfg, plainPath, cfg.targetUrl);
    steps.push({
      name: 'pg_restore',
      ok: true,
      detail: 'exit=0',
      duration_ms: Date.now() - t0,
    });
  } catch (err) {
    steps.push({
      name: 'pg_restore',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      duration_ms: 0,
    });
    return failureReport(
      reportBase,
      steps,
      'pg_restore failed',
      manifest.backup_id
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  // post-restore validations
  const validationSteps = await targetOps.runValidations();
  steps.push(...validationSteps);

  const failures = collectFailureReasons(steps);
  const ok = failures.length === 0;

  return {
    restore_status: ok ? 'ok' : 'failed',
    reason: ok ? null : failures.join(' | '),
    ...reportBase,
    backup_id: manifest.backup_id,
    finished_at: new Date().toISOString(),
    steps,
  };
}
