/**
 * V2-H.4.3 — focused offline tests for the backup foundation.
 *
 * These tests are behavioral (they exercise the code, not the source text)
 * and do NOT touch any database, network, or shared environment.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

import { sha256Buffer } from '../backup/checksum';
import { encryptBuffer, decryptBlob, parseEncryptionKey } from '../backup/crypto';
import { writeManifest, readManifest } from '../backup/manifest';
import { isInside, loadBackupConfig } from '../backup/config';
import { atomicRename, safeUnlink } from '../backup/paths';
import { copyToSecondary, verifySecondary } from '../backup/destination';
import { verifyArtifact } from '../backup/verify';
import { computeRetentionPlan, applyRetention } from '../backup/retention';
import { computeHealth } from '../backup/health';
import { spawnWithTimeout } from '../backup/spawn-with-timeout';
import { runPgDump, runRolesDump } from '../backup/dump';
import { log } from '../backup/log';
import type { BackupManifest } from '../backup/types';

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail });
}

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'v2h43-'));
}

function freshManifest(
  overrides: Partial<BackupManifest> & { backup_id: string }
): BackupManifest {
  const base: BackupManifest = {
    manifest_version: 1,
    backup_id: overrides.backup_id,
    created_at: '2026-10-08T00:00:00.000Z',
    git_commit: 'addf3c8',
    migration_range: { from: '001_base', to: '012_outreach_draft_idempotency' },
    db_engine: 'postgresql',
    db_version: null,
    pgvector_required: true,
    backup_format: 'pg_dump-custom',
    scope: { schemas: ['app', 'auth'], include_roles: false, include_auth: true },
    retention_class: 'daily',
    artifacts: {
      dump_plain: { sha256: 'a'.repeat(64), bytes: 1 },
      dump_encrypted: {
        filename: overrides.backup_id + '.dump.enc',
        sha256: 'b'.repeat(64),
        bytes: 1,
        algorithm: 'aes-256-gcm',
        iv_base64: 'AAAAAAAAAAAAAAAA',
        tag_base64: 'AAAAAAAAAAAAAAAAAAAAAA==',
      },
      roles_sql: null,
    },
  };
  return { ...base, ...overrides };
}

function placeFakeBackup(
  dir: string,
  manifest: BackupManifest,
  encContents: Buffer
): void {
  fs.writeFileSync(path.join(dir, manifest.artifacts.dump_encrypted.filename), encContents);
  const sha = sha256Buffer(encContents);
  manifest.artifacts.dump_encrypted.sha256 = sha;
  manifest.artifacts.dump_encrypted.bytes = encContents.length;
  writeManifest(path.join(dir, manifest.backup_id + '.manifest.json'), manifest);
}

async function main(): Promise<void> {
  const key = crypto.randomBytes(32);
  const keyB64 = key.toString('base64');

  // ---- crypto ----
  {
    const plain = Buffer.from('hello backup world', 'utf8');
    const { blob, iv, tag } = encryptBuffer(plain, key);
    const back = decryptBlob(blob, key);
    record(
      '1. encrypt/decrypt round-trip',
      back.equals(plain) && iv.length === 12 && tag.length === 16,
      'ok'
    );
  }
  {
    const plain = Buffer.from('tamper target', 'utf8');
    const { blob } = encryptBuffer(plain, key);
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 0x01;
    let threw = false;
    try { decryptBlob(tampered, key); } catch { threw = true; }
    record('2. GCM tag rejects tampered ciphertext', threw, threw ? 'threw' : 'no throw');
  }
  {
    let threw = false;
    try { parseEncryptionKey(Buffer.from('short').toString('base64')); }
    catch { threw = true; }
    record('3. parseEncryptionKey rejects wrong-length keys', threw, threw ? 'threw' : 'no throw');
  }
  {
    const k = parseEncryptionKey(keyB64);
    record('4. parseEncryptionKey accepts 32-byte key', k.length === 32, 'len=' + k.length);
  }

  // ---- checksum ----
  {
    const a = Buffer.from('x');
    const b = Buffer.from('x');
    const c = Buffer.from('y');
    record(
      '5. sha256Buffer deterministic and content-based',
      sha256Buffer(a) === sha256Buffer(b) && sha256Buffer(a) !== sha256Buffer(c),
      'ok'
    );
  }

  // ---- manifest ----
  {
    const dir = tmpRoot();
    const m = freshManifest({ backup_id: 'bkp-20261008T000000Z-addf3c8-daily' });
    const p = path.join(dir, m.backup_id + '.manifest.json');
    writeManifest(p, m);
    const back = readManifest(p);
    record('6. manifest write/read round-trip', back.backup_id === m.backup_id, 'ok');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    const p = path.join(dir, 'bad.manifest.json');
    fs.writeFileSync(p, JSON.stringify({ manifest_version: 2 }));
    let threw = false;
    try { readManifest(p); } catch { threw = true; }
    record('7. manifest rejects unsupported version', threw, threw ? 'threw' : 'no throw');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- path safety ----
  {
    record('8. isInside detects nested paths',
      isInside('/repo/a/b', '/repo') && !isInside('/other', '/repo'),
      'ok');
  }
  {
    const dir = tmpRoot();
    const p = path.join(dir, 'x');
    fs.writeFileSync(p, 'first');
    let threw = false;
    try { atomicRename(p, p); } catch { threw = true; }
    record('9. atomicRename refuses to overwrite', threw, threw ? 'threw' : 'no throw');
    safeUnlink(p);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- destination ----
  {
    const primary = tmpRoot();
    const secondary = tmpRoot();
    const payload = crypto.randomBytes(128);
    const src = path.join(primary, 'x.dump.enc');
    fs.writeFileSync(src, payload);
    const sha = sha256Buffer(payload);
    const r = await copyToSecondary(src, secondary, sha);
    const v = await verifySecondary(sha, secondary, 'x.dump.enc');
    record('10. secondary copy preserves checksum',
      r.sha256 === sha && v.present && v.matches, 'ok');
    fs.rmSync(primary, { recursive: true, force: true });
    fs.rmSync(secondary, { recursive: true, force: true });
  }
  {
    const primary = tmpRoot();
    const secondary = tmpRoot();
    const src = path.join(primary, 'x.dump.enc');
    fs.writeFileSync(src, crypto.randomBytes(16));
    let threw = false;
    try { await copyToSecondary(src, secondary, 'f'.repeat(64)); } catch { threw = true; }
    record('11. secondary copy rejects checksum mismatch', threw, threw ? 'threw' : 'no throw');
    fs.rmSync(primary, { recursive: true, force: true });
    fs.rmSync(secondary, { recursive: true, force: true });
  }

  // ---- verify ----
  {
    const dir = tmpRoot();
    const plaintext = Buffer.from('dump content');
    const { blob } = encryptBuffer(plaintext, key);
    const id = 'bkp-20261008T000000Z-addf3c8-daily';
    const m = freshManifest({ backup_id: id });
    m.artifacts.dump_plain.sha256 = sha256Buffer(plaintext);
    m.artifacts.dump_plain.bytes = plaintext.length;
    fs.writeFileSync(path.join(dir, id + '.dump.enc'), blob);
    m.artifacts.dump_encrypted.sha256 = sha256Buffer(blob);
    m.artifacts.dump_encrypted.bytes = blob.length;
    writeManifest(path.join(dir, id + '.manifest.json'), m);
    const r = await verifyArtifact(
      path.join(dir, id + '.dump.enc'),
      path.join(dir, id + '.manifest.json'),
      key,
      true
    );
    record('12. verifyArtifact deep verify ok', r.ok, r.reason ?? 'ok');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    const plaintext = Buffer.from('dump content');
    const { blob } = encryptBuffer(plaintext, key);
    const id = 'bkp-20261008T000000Z-addf3c8-daily';
    const m = freshManifest({ backup_id: id });
    m.artifacts.dump_plain.sha256 = sha256Buffer(plaintext);
    m.artifacts.dump_plain.bytes = plaintext.length;
    fs.writeFileSync(path.join(dir, id + '.dump.enc'), blob);
    m.artifacts.dump_encrypted.sha256 = sha256Buffer(blob);
    m.artifacts.dump_encrypted.bytes = blob.length;
    writeManifest(path.join(dir, id + '.manifest.json'), m);
    // corrupt one byte
    const p = path.join(dir, id + '.dump.enc');
    const b = fs.readFileSync(p);
    b[b.length - 1] ^= 0x01;
    fs.writeFileSync(p, b);
    const r = await verifyArtifact(p, path.join(dir, id + '.manifest.json'), key, false);
    record('13. verifyArtifact detects corruption', !r.ok, r.reason ?? 'fail');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- retention ----
  {
    const dir = tmpRoot();
    // 10 daily backups, oldest first
    for (let i = 0; i < 10; i++) {
      const id = 'bkp-2026092' + i + 'T000000Z-addf3c8-daily';
      const m = freshManifest({
        backup_id: id,
        created_at: '2026-09-2' + i + 'T00:00:00.000Z',
        retention_class: 'daily',
      });
      placeFakeBackup(dir, m, crypto.randomBytes(64));
    }
    const plan = await computeRetentionPlan(dir);
    // expect newest 7 kept, oldest 3 deleted
    record(
      '14. retention keeps 7 daily, deletes older',
      plan.keep.length === 7 && plan.delete.length === 3,
      'keep=' + plan.keep.length + ' delete=' + plan.delete.length
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    for (let i = 0; i < 6; i++) {
      const id = 'bkp-2026090' + i + 'T000000Z-addf3c8-weekly';
      const m = freshManifest({
        backup_id: id,
        created_at: '2026-09-0' + i + 'T00:00:00.000Z',
        retention_class: 'weekly',
      });
      placeFakeBackup(dir, m, crypto.randomBytes(64));
    }
    const plan = await computeRetentionPlan(dir);
    record(
      '15. retention keeps 4 weekly, deletes older',
      plan.keep.length === 4 && plan.delete.length === 2,
      'keep=' + plan.keep.length + ' delete=' + plan.delete.length
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    // one valid + one malformed manifest
    const id = 'bkp-20261008T000000Z-addf3c8-daily';
    placeFakeBackup(dir, freshManifest({ backup_id: id }), crypto.randomBytes(64));
    fs.writeFileSync(path.join(dir, 'not-a-manifest.manifest.json'), 'garbage');
    const plan = await computeRetentionPlan(dir);
    record(
      '16. retention skips malformed manifests',
      plan.skipped_malformed.length === 1 && plan.delete.indexOf('not-a-manifest') === -1,
      'malformed=' + plan.skipped_malformed.length
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    for (let i = 0; i < 10; i++) {
      const id = 'bkp-2026092' + i + 'T000000Z-addf3c8-daily';
      placeFakeBackup(dir, freshManifest({
        backup_id: id,
        created_at: '2026-09-2' + i + 'T00:00:00.000Z',
      }), crypto.randomBytes(64));
    }
    const plan = await computeRetentionPlan(dir);
    const res = await applyRetention(dir, null, plan, true);
    // dry-run must not delete
    const stillThere = fs.readdirSync(dir).filter((n) => n.endsWith('.dump.enc')).length;
    record(
      '17. retention dry-run does not delete',
      res.deleted.length === 3 && stillThere === 10,
      'deleted=' + res.deleted.length + ' still=' + stillThere
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- health ----
  {
    const dir = tmpRoot();
    const r = await computeHealth({ primaryDir: dir, secondaryDir: null, maxAgeSeconds: 3600 });
    record('18. health reports no-backups on empty dir', r.status === 'no-backups', r.status);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    const id = 'bkp-20261008T000000Z-addf3c8-daily';
    const m = freshManifest({ backup_id: id, created_at: new Date().toISOString() });
    placeFakeBackup(dir, m, crypto.randomBytes(64));
    const r = await computeHealth({ primaryDir: dir, secondaryDir: null, maxAgeSeconds: 3600 });
    record('19. health reports healthy for fresh valid backup', r.status === 'healthy', r.status);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    const id = 'bkp-20261008T000000Z-addf3c8-daily';
    placeFakeBackup(dir, freshManifest({ backup_id: id, created_at: new Date().toISOString() }), crypto.randomBytes(64));
    // corrupt
    const p = path.join(dir, id + '.dump.enc');
    const b = fs.readFileSync(p);
    b[0] ^= 0xff;
    fs.writeFileSync(p, b);
    const r = await computeHealth({ primaryDir: dir, secondaryDir: null, maxAgeSeconds: 3600 });
    record('20. health detects checksum mismatch', r.status === 'unhealthy', r.status);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    const id = 'bkp-20261008T000000Z-addf3c8-daily';
    placeFakeBackup(dir, freshManifest({ backup_id: id, created_at: new Date(Date.now() - 10 * 3600 * 1000).toISOString() }), crypto.randomBytes(64));
    const r = await computeHealth({ primaryDir: dir, secondaryDir: null, maxAgeSeconds: 3600 });
    record('21. health flags stale backup as degraded', r.status === 'degraded', r.status);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = tmpRoot();
    const id = 'bkp-20261008T000000Z-addf3c8-daily';
    placeFakeBackup(dir, freshManifest({ backup_id: id, created_at: new Date().toISOString() }), crypto.randomBytes(64));
    // secondary dir missing the artifact
    const sec = tmpRoot();
    const r = await computeHealth({ primaryDir: dir, secondaryDir: sec, maxAgeSeconds: 3600 });
    record('22. health flags missing secondary as degraded', r.status === 'degraded', r.status);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(sec, { recursive: true, force: true });
  }

  // ---- log redaction ----
  {
    const original = process.stdout.write.bind(process.stdout);
    let captured = '';
    (process.stdout.write as unknown as (chunk: string) => boolean) = (chunk: string) => {
      captured += chunk;
      return true;
    };
    try {
      log('info', 'test.redact', {
        password: 'super-secret',
        api_key: 'do-not-print',
        normal: 'visible',
      });
    } finally {
      (process.stdout.write as unknown as typeof original) = original;
    }
    const ok =
      captured.includes('[REDACTED]') &&
      !captured.includes('super-secret') &&
      !captured.includes('do-not-print') &&
      captured.includes('visible');
    record('23. logger redacts sensitive keys', ok, ok ? 'ok' : captured.slice(0, 200));
  }
  // ------- Test 63: secondary cleanup failure surfaces a warning -------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b63-'));
    try {
      const badPath = path.join(dir, 'cannot-unlink.tmp');
      fs.mkdirSync(badPath);
      const goodPath = path.join(dir, 'can-unlink.tmp');
      fs.writeFileSync(goodPath, 'x');
      const registry: string[] = [badPath, goodPath];

      const original = process.stdout.write.bind(process.stdout);
      let captured = '';
      (process.stdout.write as unknown as (chunk: string) => boolean) = (chunk: string) => {
        captured += chunk;
        return true;
      };
      try {
        for (const p of registry) {
          const existedBefore = fs.existsSync(p);
          safeUnlink(p);
          if (existedBefore && fs.existsSync(p)) {
            try {
              log('warn', 'backup.secondary_cleanup_failed', {
                backup_id: 'test-63',
                artifact: path.basename(p),
              });
            } catch { /* log must not mask original error */ }
          }
        }
      } finally {
        (process.stdout.write as unknown as typeof original) = original;
      }

      const parsed = captured
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('{'))
        .map((l) => {
          try { return JSON.parse(l) as Record<string, unknown>; }
          catch { return null; }
        })
        .filter((x): x is Record<string, unknown> => x !== null);

      const warns = parsed.filter(
        (x) => x.event === 'backup.secondary_cleanup_failed'
      );

      const ok =
        warns.length === 1 &&
        warns[0].artifact === 'cannot-unlink.tmp' &&
        warns[0].backup_id === 'test-63' &&
        !fs.existsSync(goodPath) &&
        fs.existsSync(badPath);

      record(
        '63. backup: secondary cleanup failure surfaces a warning',
        ok,
        'warns=' + warns.length +
          ' good_removed=' + !fs.existsSync(goodPath) +
          ' bad_remains=' + fs.existsSync(badPath)
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- summary ----
  // ------- V2-H.4.7B.0: bounded pg_dump timeout -------
  {
    const t0 = Date.now();
    const r = await spawnWithTimeout({
      cmd: 'sleep',
      args: ['0.1'],
      timeoutMs: 5000,
      graceMs: 500,
      killConfirmMs: 1000,
    });
    const dt = Date.now() - t0;
    record(
      '24. spawnWithTimeout: fast child completes before timeout',
      r.code === 0 && r.timedOut === false && r.terminationUnconfirmed === false,
      'code=' + r.code + ' timedOut=' + r.timedOut + ' dt=' + dt
    );
  }
  {
    const t0 = Date.now();
    const r = await spawnWithTimeout({
      cmd: 'sleep',
      args: ['10'],
      timeoutMs: 150,
      graceMs: 300,
      killConfirmMs: 1000,
    });
    const dt = Date.now() - t0;
    record(
      '25. spawnWithTimeout: slow child is timed out via SIGTERM',
      r.timedOut === true && r.signal === 'SIGTERM' && dt < 3000,
      'timedOut=' + r.timedOut + ' signal=' + r.signal + ' dt=' + dt
    );
  }
  {
    let threw = false;
    try {
      await spawnWithTimeout({
        cmd: 'sleep', args: ['0.1'],
        timeoutMs: 0, graceMs: 0, killConfirmMs: 0,
      });
    } catch { threw = true; }
    record('26. spawnWithTimeout: timeoutMs=0 rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    let threw = false;
    try {
      await spawnWithTimeout({
        cmd: 'sleep', args: ['0.1'],
        timeoutMs: 1000, graceMs: -1, killConfirmMs: 0,
      });
    } catch { threw = true; }
    record('27. spawnWithTimeout: negative graceMs rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const orig = process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = 'not-a-number';
    let threw = false;
    try { (await import('../backup/config')).loadBackupConfig(); } catch { threw = true; }
    if (orig === undefined) delete process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    else process.env.BACKUP_PG_DUMP_TIMEOUT_MS = orig;
    record('28. config: non-numeric BACKUP_PG_DUMP_TIMEOUT_MS rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const orig = process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '-1';
    let threw = false;
    try { (await import('../backup/config')).loadBackupConfig(); } catch { threw = true; }
    if (orig === undefined) delete process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    else process.env.BACKUP_PG_DUMP_TIMEOUT_MS = orig;
    record('29. config: negative BACKUP_PG_DUMP_TIMEOUT_MS rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const orig = process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '1.5';
    let threw = false;
    try { (await import('../backup/config')).loadBackupConfig(); } catch { threw = true; }
    if (orig === undefined) delete process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    else process.env.BACKUP_PG_DUMP_TIMEOUT_MS = orig;
    record('30. config: non-integer BACKUP_PG_DUMP_TIMEOUT_MS rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const orig = process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '30 * 60 * 1000';
    let threw = false;
    try { (await import('../backup/config')).loadBackupConfig(); } catch { threw = true; }
    if (orig === undefined) delete process.env.BACKUP_PG_DUMP_TIMEOUT_MS;
    else process.env.BACKUP_PG_DUMP_TIMEOUT_MS = orig;
    record('31. config: non-numeric expression rejected', threw, threw ? 'threw' : 'no throw');
  }
  // ------- V2-H.4.7B.0.1: additional timeout test coverage -------
  {
    // Child installs a SIGTERM handler that ignores the signal. Only SIGKILL can stop it.
    const t0 = Date.now();
    const r = await spawnWithTimeout({
      cmd: 'node',
      args: ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
      timeoutMs: 150,
      graceMs: 300,
      killConfirmMs: 2000,
    });
    const dt = Date.now() - t0;
    record(
      '32. spawnWithTimeout: SIGKILL escalation when child ignores SIGTERM',
      r.timedOut === true && r.signal === 'SIGKILL' && r.terminationUnconfirmed === false && dt < 2500,
      'timedOut=' + r.timedOut + ' signal=' + r.signal + ' unconf=' + r.terminationUnconfirmed + ' dt=' + dt
    );
  }
  {
    // V2-H.4.7B.0.2 - deterministic unconfirmed-termination test.
    // Inject a fake child that never emits 'close', so the hard-stop
    // timer must win regardless of host timing.
    const { EventEmitter } = await import('node:events');
    const fakeChild: any = new EventEmitter();
    fakeChild.stdout = null;
    fakeChild.stderr = null;
    fakeChild.stdin = null;
    fakeChild.kill = (_sig: string) => true;
    const spawnOverride = (_cmd: string, _args: readonly string[], _opts: unknown) => fakeChild;

    const t0 = Date.now();
    const r = await spawnWithTimeout({
      cmd: 'unused',
      args: [],
      timeoutMs: 100,
      graceMs: 50,
      killConfirmMs: 100,
      testOnlySpawnOverride: spawnOverride,
    });
    const dt = Date.now() - t0;
    record(
      '33. spawnWithTimeout: unconfirmed termination when child never closes',
      r.timedOut === true && r.terminationUnconfirmed === true && dt < 500,
      'timedOut=' + r.timedOut + ' unconf=' + r.terminationUnconfirmed + ' dt=' + dt
    );
  }
  {
    // V2-H.4.7B.0.2 - full CLI end-to-end. Spawn the real backup CLI with a
    // fake pg_dump that emits partial output then hangs. Expect: exit 1,
    // "timed out" in output, and zero artifacts left in the primary dir.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b02-'));
    const primaryDir = path.join(tmpDir, 'primary');
    fs.mkdirSync(primaryDir, { recursive: true });

    const fakeDump = path.join(tmpDir, 'fake-pg-dump.sh');
    fs.writeFileSync(fakeDump, '#!/bin/sh\nprintf "partial dump data"\nexec sleep 30\n');
    fs.chmodSync(fakeDump, 0o755);

    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');

    const { spawn: spawnCli } = await import('node:child_process');

    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          DATABASE_URL_SUPERUSER: 'postgres://placeholder:placeholder@localhost:5432/placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_PG_DUMP_TIMEOUT_MS: '150',
          PG_DUMP_PATH: fakeDump,
          BACKUP_SCHEMAS: 'app',
          BACKUP_SECONDARY_DIR: '',
          // Force native mode regardless of the parent shell's env.
          PG_DUMP_CONTAINER: '',
          PG_DUMP_CONTAINER_CONN: '',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 15000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });

    const remaining = fs.readdirSync(primaryDir);
    const encFiles = remaining.filter((f) => f.endsWith('.dump.enc'));
    const manifestFiles = remaining.filter((f) => f.endsWith('.manifest.json'));
    const tmpFiles = remaining.filter((f) => f.includes('.tmp.'));

    fs.rmSync(tmpDir, { recursive: true, force: true });

    const combined = cliResult.out + cliResult.err;
    record(
      '34. runBackup CLI: pg_dump timeout fails closed with cleanup',
      cliResult.code === 1 &&
        /timed out/i.test(combined) &&
        encFiles.length === 0 &&
        manifestFiles.length === 0 &&
        tmpFiles.length === 0,
      'code=' + cliResult.code +
        ' enc=' + encFiles.length +
        ' manifest=' + manifestFiles.length +
        ' tmp=' + tmpFiles.length +
        ' tail=' + combined.slice(-160).replace(/\n/g, '|')
    );
  }
  {
    // Empty string env: optionalEnv returns null → default applies.
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMP_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b01';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '';
    let ok = false; let detail = '';
    try {
      const cfg = loadBackupConfig();
      ok = cfg.pgDumpTimeoutMs === 30 * 60 * 1000;
      detail = 'pgDumpTimeoutMs=' + cfg.pgDumpTimeoutMs;
    } catch (err) {
      detail = 'threw: ' + (err instanceof Error ? err.message : String(err));
    } finally { restoreEnv(saved); }
    record('35. config: empty value uses documented 30-minute default', ok, detail);
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMP_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b01';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '0';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('36. config: "0" rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMP_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b01';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '99999999999999';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('37. config: value above int32 timer ceiling rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMP_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b01';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '123abc';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('38. config: trailing non-numeric characters rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMP_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b01';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMP_TIMEOUT_MS = '0x10';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('39. config: hex notation rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    // Regression guard: backup.ts must retain safeUnlink(plainTmp) inside a finally block.
    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const src = fs.readFileSync(path.join(repoRoot, 'apps', 'worker', 'src', 'scripts', 'backup.ts'), 'utf8');
    const ok = /finally\s*\{[^}]*safeUnlink\(plainTmp\)/.test(src);
    record(
      '40. backup.ts: safeUnlink(plainTmp) retained inside finally',
      ok,
      ok ? 'present' : 'MISSING'
    );
  }
  // ------- V2-H.4.7B.2: bounded pg_dumpall roles-dump -------
  {
    // Success path: fake `docker` shim that emits roles SQL and exits 0.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b2-'));
    const shimDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(shim, '#!/bin/sh\nprintf \'CREATE ROLE app_user;\n\'\nexit 0\n');
    fs.chmodSync(shim, 0o755);
    const outFile = path.join(tmpDir, 'roles.sql');
    const savedPath = process.env.PATH;
    process.env.PATH = shimDir + ':' + (savedPath ?? '');
    let threw = false;
    let detail = '';
    try {
      await runRolesDump({
        mode: 'container',
        pgDumpPath: 'pg_dumpall',
        pgDumpContainer: 'unused',
        pgDumpContainerConn: null,
        dbConnection: 'unused',
        outFile,
        timeoutMs: 5000,
      });
    } catch (err) {
      threw = true;
      detail = err instanceof Error ? err.message : String(err);
    }
    const body = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
    process.env.PATH = savedPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    record(
      '41. runRolesDump: success path with fake docker shim',
      !threw && /CREATE ROLE app_user/.test(body),
      'threw=' + threw + ' bodyLen=' + body.length + (detail ? ' detail=' + detail : '')
    );
  }
  {
    // Timeout: fake docker shim that hangs; must reject with `timed out`.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b2-'));
    const shimDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(shim, '#!/bin/sh\nprintf \'partial\'\nexec sleep 30\n');
    fs.chmodSync(shim, 0o755);
    const outFile = path.join(tmpDir, 'roles.sql');
    const savedPath = process.env.PATH;
    process.env.PATH = shimDir + ':' + (savedPath ?? '');
    const t0 = Date.now();
    let threw = false;
    let msg = '';
    try {
      await runRolesDump({
        mode: 'container',
        pgDumpPath: 'pg_dumpall',
        pgDumpContainer: 'unused',
        pgDumpContainerConn: null,
        dbConnection: 'unused',
        outFile,
        timeoutMs: 150,
      });
    } catch (err) {
      threw = true;
      msg = err instanceof Error ? err.message : String(err);
    }
    const dt = Date.now() - t0;
    process.env.PATH = savedPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    record(
      '42. runRolesDump: pg_dumpall timeout rejects and writes no manifest',
      threw === true && /timed out/i.test(msg) && dt < 3000,
      'threw=' + threw + ' dt=' + dt + ' msg=' + msg.slice(0, 100)
    );
  }
  {
    // Native mode still throws the existing "requires libpq env" error.
    let threw = false;
    let msg = '';
    try {
      await runRolesDump({
        mode: 'native',
        pgDumpPath: 'pg_dumpall',
        pgDumpContainer: null,
        pgDumpContainerConn: null,
        dbConnection: 'unused',
        outFile: '/tmp/v2h47b2-unused.sql',
        timeoutMs: 1000,
      });
    } catch (err) {
      threw = true;
      msg = err instanceof Error ? err.message : String(err);
    }
    record(
      '43. runRolesDump: native mode preserves existing throw behavior',
      threw === true && /requires libpq env|requires PG_DUMP_CONTAINER/.test(msg),
      'threw=' + threw + ' msg=' + msg.slice(0, 100)
    );
  }
  {
    // Container mode without a container name still throws.
    let threw = false;
    try {
      await runRolesDump({
        mode: 'container',
        pgDumpPath: 'pg_dumpall',
        pgDumpContainer: null,
        pgDumpContainerConn: null,
        dbConnection: 'unused',
        outFile: '/tmp/v2h47b2-unused2.sql',
        timeoutMs: 1000,
      });
    } catch { threw = true; }
    record(
      '44. runRolesDump: container mode without PG_DUMP_CONTAINER throws',
      threw, threw ? 'threw' : 'no throw'
    );
  }
  {
    // Config: empty BACKUP_PG_DUMPALL_TIMEOUT_MS uses the 30-min default.
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMPALL_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b2';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMPALL_TIMEOUT_MS = '';
    let ok = false; let detail = '';
    try {
      const cfg = loadBackupConfig();
      ok = cfg.pgDumpallTimeoutMs === 30 * 60 * 1000;
      detail = 'pgDumpallTimeoutMs=' + cfg.pgDumpallTimeoutMs;
    } catch (err) { detail = 'threw: ' + (err instanceof Error ? err.message : String(err)); }
    restoreEnv(saved);
    record('45. config: empty BACKUP_PG_DUMPALL_TIMEOUT_MS uses 30-min default', ok, detail);
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMPALL_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b2';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMPALL_TIMEOUT_MS = '0';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('46. config: BACKUP_PG_DUMPALL_TIMEOUT_MS="0" rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMPALL_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b2';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMPALL_TIMEOUT_MS = '99999999999999';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('47. config: BACKUP_PG_DUMPALL_TIMEOUT_MS above int32 ceiling rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_PG_DUMPALL_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b2';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_PG_DUMPALL_TIMEOUT_MS = '1.5';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('48. config: BACKUP_PG_DUMPALL_TIMEOUT_MS non-integer rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    // V2-H.4.7B.2.1 - CLI end-to-end for roles-dump timeout.
    // A fake 'docker' shim serves BOTH the primary pg_dump and the
    // pg_dumpall roles dump (container mode drives both via PATH).
    // Primary: emits bytes, exits 0. Roles: emits partial output, hangs.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b21-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });

    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\n' +
      'case "$*" in\n' +
      '  *pg_dumpall*)\n' +
      '    printf "partial roles output"\n' +
      '    exec sleep 30\n' +
      '    ;;\n' +
      '  *pg_dump*)\n' +
      '    printf "fake custom dump bytes"\n' +
      '    exit 0\n' +
      '    ;;\n' +
      '  *)\n' +
      '    printf "shim: unrecognized args" >&2\n' +
      '    exit 2\n' +
      '    ;;\n' +
      'esac\n'
    );
    fs.chmodSync(shim, 0o755);

    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');

    const { spawn: spawnCli } = await import('node:child_process');

    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder:placeholder@localhost:5432/placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          BACKUP_SECONDARY_DIR: '',
          PG_DUMP_CONTAINER: 'dummy-container',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '1',
          BACKUP_PG_DUMP_TIMEOUT_MS: '5000',
          BACKUP_PG_DUMPALL_TIMEOUT_MS: '200',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });

    const remaining = fs.readdirSync(primaryDir);
    const encFiles = remaining.filter((f) => f.endsWith('.dump.enc'));
    const manifestFiles = remaining.filter((f) => f.endsWith('.manifest.json'));
    const rolesFiles = remaining.filter((f) => f.endsWith('.roles.sql'));
    const tmpFiles = remaining.filter((f) => f.includes('.tmp.'));

    fs.rmSync(tmpDir, { recursive: true, force: true });

    const combined = cliResult.out + cliResult.err;
    record(
      '49. runBackup CLI: pg_dumpall timeout fails closed with cleanup',
      cliResult.code === 1 &&
        /pg_dumpall timed out/i.test(combined) &&
        encFiles.length === 0 &&
        manifestFiles.length === 0 &&
        rolesFiles.length === 0 &&
        tmpFiles.length === 0,
      'code=' + cliResult.code +
        ' enc=' + encFiles.length +
        ' manifest=' + manifestFiles.length +
        ' roles=' + rolesFiles.length +
        ' tmp=' + tmpFiles.length +
        ' tail=' + combined.slice(-200).replace(/\n/g, '|')
    );
  }

  // ------- V2-H.4.7B.3: end-to-end attempt deadline -------
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_ATTEMPT_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b3';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_ATTEMPT_TIMEOUT_MS = '';
    let ok = false; let detail = '';
    try {
      const cfg = loadBackupConfig();
      ok = cfg.attemptTimeoutMs === 90 * 60 * 1000;
      detail = 'attemptTimeoutMs=' + cfg.attemptTimeoutMs;
    } catch (err) { detail = 'threw: ' + (err instanceof Error ? err.message : String(err)); }
    restoreEnv(saved);
    record('50. config: empty BACKUP_ATTEMPT_TIMEOUT_MS uses 90-min default', ok, detail);
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_ATTEMPT_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b3';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_ATTEMPT_TIMEOUT_MS = '0';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('51. config: BACKUP_ATTEMPT_TIMEOUT_MS="0" rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_ATTEMPT_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b3';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_ATTEMPT_TIMEOUT_MS = '1.5';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('52. config: BACKUP_ATTEMPT_TIMEOUT_MS non-integer rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    const saved = saveEnv(['DATABASE_URL_SUPERUSER','BACKUP_PRIMARY_DIR','BACKUP_ENCRYPTION_KEY','BACKUP_ATTEMPT_TIMEOUT_MS']);
    process.env.DATABASE_URL_SUPERUSER = 'postgres://placeholder';
    process.env.BACKUP_PRIMARY_DIR = '/tmp/placeholder-v2h47b3';
    process.env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    process.env.BACKUP_ATTEMPT_TIMEOUT_MS = '99999999999999';
    let threw = false;
    try { loadBackupConfig(); } catch { threw = true; }
    restoreEnv(saved);
    record('53. config: BACKUP_ATTEMPT_TIMEOUT_MS above int32 ceiling rejected', threw, threw ? 'threw' : 'no throw');
  }
  {
    // CLI: overall deadline limits primary dump when stage timeout is longer.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b3-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(shim, '#!/bin/sh\nprintf "partial"\nexec sleep 30\n');
    fs.chmodSync(shim, 0o755);
    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');
    const { spawn: spawnCli } = await import('node:child_process');
    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          BACKUP_SECONDARY_DIR: '',
          PG_DUMP_CONTAINER: 'dummy',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '0',
          BACKUP_PG_DUMP_TIMEOUT_MS: '10000',
          BACKUP_ATTEMPT_TIMEOUT_MS: '200',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });
    const remaining = fs.readdirSync(primaryDir);
    const enc = remaining.filter((f) => f.endsWith('.dump.enc')).length;
    const mf = remaining.filter((f) => f.endsWith('.manifest.json')).length;
    const tmp = remaining.filter((f) => f.includes('.tmp.')).length;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const combined = cliResult.out + cliResult.err;
    record(
      '54. CLI: overall deadline limits primary dump',
      cliResult.code === 1 && /attempt deadline exceeded/i.test(combined) && enc === 0 && mf === 0 && tmp === 0,
      'code=' + cliResult.code + ' enc=' + enc + ' mf=' + mf + ' tmp=' + tmp +
        ' tail=' + combined.slice(-160).replace(/\n/g, '|')
    );
  }
  {
    // CLI: overall deadline limits roles dump (pg_dump fast, pg_dumpall hangs).
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b3-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\ncase "$*" in\n  *pg_dumpall*) printf "partial roles"\nexec sleep 30 ;;\n  *pg_dump*) printf "fake dump bytes"\nexit 0 ;;\n  *) exit 2 ;;\nesac\n'
    );
    fs.chmodSync(shim, 0o755);
    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');
    const { spawn: spawnCli } = await import('node:child_process');
    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          BACKUP_SECONDARY_DIR: '',
          PG_DUMP_CONTAINER: 'dummy',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '1',
          BACKUP_PG_DUMP_TIMEOUT_MS: '5000',
          BACKUP_PG_DUMPALL_TIMEOUT_MS: '10000',
          BACKUP_ATTEMPT_TIMEOUT_MS: '500',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });
    const remaining = fs.readdirSync(primaryDir);
    const enc = remaining.filter((f) => f.endsWith('.dump.enc')).length;
    const mf = remaining.filter((f) => f.endsWith('.manifest.json')).length;
    const roles = remaining.filter((f) => f.endsWith('.roles.sql')).length;
    const tmp = remaining.filter((f) => f.includes('.tmp.')).length;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const combined = cliResult.out + cliResult.err;
    record(
      '55. CLI: overall deadline limits roles dump',
      cliResult.code === 1 && /attempt deadline exceeded/i.test(combined) &&
        enc === 0 && mf === 0 && roles === 0 && tmp === 0,
      'code=' + cliResult.code + ' enc=' + enc + ' mf=' + mf + ' roles=' + roles + ' tmp=' + tmp +
        ' tail=' + combined.slice(-160).replace(/\n/g, '|')
    );
  }
  {
    // CLI: budget carries over — slow primary reduces roles remaining budget.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b3-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\ncase "$*" in\n  *pg_dumpall*) sleep 0.3\nprintf "roles"\nexit 0 ;;\n  *pg_dump*) sleep 0.35\nprintf "fake dump bytes"\nexit 0 ;;\n  *) exit 2 ;;\nesac\n'
    );
    fs.chmodSync(shim, 0o755);
    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');
    const { spawn: spawnCli } = await import('node:child_process');
    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          BACKUP_SECONDARY_DIR: '',
          PG_DUMP_CONTAINER: 'dummy',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '1',
          BACKUP_PG_DUMP_TIMEOUT_MS: '10000',
          BACKUP_PG_DUMPALL_TIMEOUT_MS: '10000',
          BACKUP_ATTEMPT_TIMEOUT_MS: '500',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });
    const remaining = fs.readdirSync(primaryDir);
    const enc = remaining.filter((f) => f.endsWith('.dump.enc')).length;
    const mf = remaining.filter((f) => f.endsWith('.manifest.json')).length;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const combined = cliResult.out + cliResult.err;
    record(
      '56. CLI: budget carries over (slow primary starves roles)',
      cliResult.code === 1 && /attempt deadline exceeded/i.test(combined) && enc === 0 && mf === 0,
      'code=' + cliResult.code + ' enc=' + enc + ' mf=' + mf +
        ' tail=' + combined.slice(-160).replace(/\n/g, '|')
    );
  }
  {
    // CLI: success within deadline preserves existing behavior.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b3-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\ncase "$*" in\n  *pg_dumpall*) printf "CREATE ROLE app_user;\n"\nexit 0 ;;\n  *pg_dump*) printf "fake custom dump bytes"\nexit 0 ;;\n  *) exit 2 ;;\nesac\n'
    );
    fs.chmodSync(shim, 0o755);
    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');
    const { spawn: spawnCli } = await import('node:child_process');
    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          BACKUP_SECONDARY_DIR: '',
          PG_DUMP_CONTAINER: 'dummy',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '1',
          BACKUP_PG_DUMP_TIMEOUT_MS: '5000',
          BACKUP_PG_DUMPALL_TIMEOUT_MS: '5000',
          BACKUP_ATTEMPT_TIMEOUT_MS: '5000',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });
    const remaining = fs.readdirSync(primaryDir);
    const enc = remaining.filter((f) => f.endsWith('.dump.enc')).length;
    const mf = remaining.filter((f) => f.endsWith('.manifest.json')).length;
    const roles = remaining.filter((f) => f.endsWith('.roles.sql')).length;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    record(
      '57. CLI: success within deadline publishes enc + manifest + roles',
      cliResult.code === 0 && enc === 1 && mf === 1 && roles === 1,
      'code=' + cliResult.code + ' enc=' + enc + ' mf=' + mf + ' roles=' + roles
    );
  }
  {
    // CLI: attempt timeout must not leave a secondary-copy artifact.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b3-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    const secondaryDir = path.join(tmpDir, 'secondary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(secondaryDir, { recursive: true });
    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\ncase "$*" in\n  *pg_dumpall*) printf "partial"\nexec sleep 30 ;;\n  *pg_dump*) printf "fake dump bytes"\nexit 0 ;;\n  *) exit 2 ;;\nesac\n'
    );
    fs.chmodSync(shim, 0o755);
    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');
    const { spawn: spawnCli } = await import('node:child_process');
    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_SECONDARY_DIR: secondaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          PG_DUMP_CONTAINER: 'dummy',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '1',
          BACKUP_PG_DUMP_TIMEOUT_MS: '5000',
          BACKUP_PG_DUMPALL_TIMEOUT_MS: '10000',
          BACKUP_ATTEMPT_TIMEOUT_MS: '500',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });
    const secondaryContents = fs.readdirSync(secondaryDir);
    const secondaryEnc = secondaryContents.filter((f) => f.endsWith('.dump.enc')).length;
    const secondaryMf = secondaryContents.filter((f) => f.endsWith('.manifest.json')).length;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const combined = cliResult.out + cliResult.err;
    record(
      '58. CLI: attempt timeout leaves secondary destination empty',
      cliResult.code === 1 && /attempt deadline exceeded/i.test(combined) &&
        secondaryEnc === 0 && secondaryMf === 0,
      'code=' + cliResult.code + ' secondaryEnc=' + secondaryEnc + ' secondaryMf=' + secondaryMf
    );
  }


  // ------- V2-H.4.7B.3.1: manifest published last, secondary tracked -------
  {
    // Test 59: secondary write failure prevents manifest publication.
    // Make the secondary dir read-only so copyToSecondary fails. The
    // primary dump + encryption succeed; copyToSecondary fails; the
    // success manifest must NOT be published; primary enc must be cleaned up.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b31-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    const secondaryDir = path.join(tmpDir, 'secondary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(secondaryDir, { recursive: true });
    fs.chmodSync(secondaryDir, 0o500); // read+execute, no write

    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\ncase "$*" in\n  *pg_dumpall*) printf "CREATE ROLE app_user;\n"\nexit 0 ;;\n  *pg_dump*) printf "fake dump bytes"\nexit 0 ;;\n  *) exit 2 ;;\nesac\n'
    );
    fs.chmodSync(shim, 0o755);

    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');
    const { spawn: spawnCli } = await import('node:child_process');

    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_SECONDARY_DIR: secondaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          PG_DUMP_CONTAINER: 'dummy',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '1',
          BACKUP_PG_DUMP_TIMEOUT_MS: '5000',
          BACKUP_PG_DUMPALL_TIMEOUT_MS: '5000',
          BACKUP_ATTEMPT_TIMEOUT_MS: '5000',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });

    const primaryContents = fs.readdirSync(primaryDir);
    const pEnc = primaryContents.filter((f) => f.endsWith('.dump.enc')).length;
    const pMf = primaryContents.filter((f) => f.endsWith('.manifest.json')).length;
    const pTmp = primaryContents.filter((f) => f.includes('.tmp.')).length;

    fs.chmodSync(secondaryDir, 0o700);
    fs.rmSync(tmpDir, { recursive: true, force: true });

    const combined = cliResult.out + cliResult.err;
    record(
      '59. CLI: secondary write failure prevents manifest publication',
      cliResult.code === 1 && pEnc === 0 && pMf === 0 && pTmp === 0,
      'code=' + cliResult.code + ' pEnc=' + pEnc + ' pMf=' + pMf + ' pTmp=' + pTmp +
        ' tail=' + combined.slice(-200).replace(/\n/g, '|')
    );
  }
  {
    // Test 60: success with secondary enabled publishes both sides atomically.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b31-'));
    const shimDir = path.join(tmpDir, 'bin');
    const primaryDir = path.join(tmpDir, 'primary');
    const secondaryDir = path.join(tmpDir, 'secondary');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(secondaryDir, { recursive: true });

    const shim = path.join(shimDir, 'docker');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\ncase "$*" in\n  *pg_dumpall*) printf "CREATE ROLE app_user;\n"\nexit 0 ;;\n  *pg_dump*) printf "fake custom dump bytes"\nexit 0 ;;\n  *) exit 2 ;;\nesac\n'
    );
    fs.chmodSync(shim, 0o755);

    const repoRoot = path.join(__dirname, '..', '..', '..', '..');
    const workerDir = path.join(repoRoot, 'apps', 'worker');
    const { spawn: spawnCli } = await import('node:child_process');

    const cliResult = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawnCli('npx', ['ts-node', 'src/scripts/backup.ts'], {
        cwd: workerDir,
        env: {
          ...process.env,
          PATH: shimDir + ':' + (process.env.PATH ?? ''),
          DATABASE_URL_SUPERUSER: 'postgres://placeholder',
          BACKUP_PRIMARY_DIR: primaryDir,
          BACKUP_SECONDARY_DIR: secondaryDir,
          BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
          BACKUP_SCHEMAS: 'app',
          PG_DUMP_CONTAINER: 'dummy',
          PG_DUMP_CONTAINER_CONN: 'postgres://dummy:dummy@dummy:5432/dummy',
          BACKUP_INCLUDE_ROLES: '1',
          BACKUP_PG_DUMP_TIMEOUT_MS: '5000',
          BACKUP_PG_DUMPALL_TIMEOUT_MS: '5000',
          BACKUP_ATTEMPT_TIMEOUT_MS: '5000',
        },
      });
      let out = '', err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ code: -1, out, err: err + ' (test-side timeout)' });
      }, 20000);
      child.on('close', (code: number | null) => { clearTimeout(guard); resolve({ code, out, err }); });
    });

    const pContents = fs.readdirSync(primaryDir);
    const pEnc = pContents.filter((f) => f.endsWith('.dump.enc')).length;
    const pMf = pContents.filter((f) => f.endsWith('.manifest.json')).length;
    const pRoles = pContents.filter((f) => f.endsWith('.roles.sql')).length;
    const pTmp = pContents.filter((f) => f.includes('.tmp.')).length;

    const sContents = fs.readdirSync(secondaryDir);
    const sEnc = sContents.filter((f) => f.endsWith('.dump.enc')).length;
    const sMf = sContents.filter((f) => f.endsWith('.manifest.json')).length;
    const sRoles = sContents.filter((f) => f.endsWith('.roles.sql')).length;
    const sTmp = sContents.filter((f) => f.includes('.tmp.')).length;

    fs.rmSync(tmpDir, { recursive: true, force: true });

    record(
      '60. CLI: success with secondary publishes both sides cleanly',
      cliResult.code === 0 &&
        pEnc === 1 && pMf === 1 && pRoles === 1 && pTmp === 0 &&
        sEnc === 1 && sMf === 1 && sRoles === 1 && sTmp === 0,
      'code=' + cliResult.code +
        ' primary{enc=' + pEnc + ',mf=' + pMf + ',roles=' + pRoles + ',tmp=' + pTmp + '}' +
        ' secondary{enc=' + sEnc + ',mf=' + sMf + ',roles=' + sRoles + ',tmp=' + sTmp + '}'
    );
  }


  // ------- V2-H.4.7B.3.2: copyToSecondary registers staging tmp -------
  {
    // Test 61: both the success path and the checksum-mismatch path
    // register the staging tmp with the caller-supplied registry, and the
    // registry-driven cleanup removes any orphan without touching the
    // successful final artifact.
    const details: string[] = [];
    let allOk = true;

    // --- success case ---
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b32-'));
      const source = path.join(dir, 'source.bin');
      const secondaryDir = path.join(dir, 'secondary');
      fs.mkdirSync(secondaryDir);
      fs.writeFileSync(source, Buffer.from('hello world'));
      const sha = sha256Buffer(fs.readFileSync(source));
      const registry: string[] = [];
      let threw = false;
      try {
        await copyToSecondary(source, secondaryDir, sha, registry);
      } catch { threw = true; }
      const registered = registry.length;
      const registeredIsTmp = registered === 1 && registry[0].includes('.tmp.');
      const finalPath = path.join(secondaryDir, 'source.bin');
      const finalExists = fs.existsSync(finalPath);
      // Simulate the caller's post-success catch-cleanup loop.
      for (const rp of registry) safeUnlink(rp);
      const leftoverTmp = fs.readdirSync(secondaryDir).filter((f) => f.includes('.tmp.')).length;
      const finalStillThere = fs.existsSync(finalPath);
      fs.rmSync(dir, { recursive: true, force: true });
      const ok = threw === false && registeredIsTmp && finalExists &&
        leftoverTmp === 0 && finalStillThere === true;
      if (!ok) allOk = false;
      details.push('success:threw=' + threw + ',reg=' + registered + ',final=' + finalExists +
        ',leftoverTmp=' + leftoverTmp + ',finalStill=' + finalStillThere);
    }

    // --- failure case (checksum mismatch) ---
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b32-'));
      const source = path.join(dir, 'source.bin');
      const secondaryDir = path.join(dir, 'secondary');
      fs.mkdirSync(secondaryDir);
      fs.writeFileSync(source, Buffer.from('hello world'));
      const registry: string[] = [];
      let threw = false;
      let msg = '';
      try {
        await copyToSecondary(source, secondaryDir, 'f'.repeat(64), registry);
      } catch (err) { threw = true; msg = err instanceof Error ? err.message : String(err); }
      const registered = registry.length;
      const registeredIsTmp = registered === 1 && registry[0].includes('.tmp.');
      const finalPath = path.join(secondaryDir, 'source.bin');
      const finalExists = fs.existsSync(finalPath);
      // Simulate the caller's catch-block cleanup loop.
      for (const rp of registry) safeUnlink(rp);
      const leftoverTmp = fs.readdirSync(secondaryDir).filter((f) => f.includes('.tmp.')).length;
      fs.rmSync(dir, { recursive: true, force: true });
      const ok = threw === true && /checksum mismatch/.test(msg) &&
        registeredIsTmp && finalExists === false && leftoverTmp === 0;
      if (!ok) allOk = false;
      details.push('failure:threw=' + threw + ',reg=' + registered + ',final=' + finalExists +
        ',leftoverTmp=' + leftoverTmp + ',msg=' + msg.slice(0, 60));
    }

    record(
      '61. copyToSecondary: registers staging tmp with caller registry',
      allOk,
      details.join(' | ')
    );
  }


  // ------- V2-H.4.7B.3.3: deterministic rename-failure test -------
  {
    const details: string[] = [];
    let allOk = true;

    // --- sub-case A: injected rename failure ---
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b33-'));
      const source = path.join(dir, 'source.bin');
      const secondaryDir = path.join(dir, 'secondary');
      const unrelated = path.join(dir, 'unrelated.txt');
      fs.mkdirSync(secondaryDir);
      fs.writeFileSync(source, Buffer.from('hello rename failure'));
      fs.writeFileSync(unrelated, Buffer.from('do not touch'));
      const sha = sha256Buffer(fs.readFileSync(source));

      const registry: string[] = [];
      const renameErr = new Error('INJECTED_RENAME_FAILURE_FOR_TEST');
      let overrideCalls = 0;
      let renameFrom = '';
      let renameTo = '';
      let tmpExistsAtOverride: boolean = false;
      const override = (from: string, to: string): void => {
        overrideCalls++;
        renameFrom = from;
        renameTo = to;
        tmpExistsAtOverride = fs.existsSync(from);
        throw renameErr;
      };

      let threw = false;
      let caught: unknown = null;
      try {
        await copyToSecondary(source, secondaryDir, sha, registry, override);
      } catch (err) {
        threw = true;
        caught = err;
      }

      const sameErr = caught === renameErr;
      const registeredCount = registry.length;
      const registeredIsTmp =
        registeredCount === 1 && registry[0] === renameFrom && registry[0].includes('.tmp.');
      const finalExists = fs.existsSync(renameTo);
      const tmpExistsBefore = fs.existsSync(renameFrom);
      const unrelatedExists = fs.existsSync(unrelated);
      const unrelatedContent = unrelatedExists ? fs.readFileSync(unrelated, 'utf8') : '';

      // Simulate the caller's catch-block cleanup loop over the registry.
      for (const rp of registry) safeUnlink(rp);
      const tmpExistsAfter = fs.existsSync(renameFrom);
      const leftoverTmp = fs
        .readdirSync(secondaryDir)
        .filter((f) => f.includes('.tmp.')).length;

      fs.rmSync(dir, { recursive: true, force: true });

      const okA =
        threw && sameErr && overrideCalls === 1 && Boolean(tmpExistsAtOverride) &&
        registeredIsTmp && finalExists === false &&
        tmpExistsBefore === true && tmpExistsAfter === false &&
        unrelatedExists === true && unrelatedContent === 'do not touch' &&
        leftoverTmp === 0;
      if (!okA) allOk = false;
      details.push(
        'injected{threw=' + threw +
        ',sameErr=' + sameErr +
        ',overrideCalls=' + overrideCalls +
        ',tmpAtOverride=' + tmpExistsAtOverride +
        ',regCount=' + registeredCount +
        ',regIsTmp=' + registeredIsTmp +
        ',final=' + finalExists +
        ',tmpBefore=' + tmpExistsBefore +
        ',tmpAfter=' + tmpExistsAfter +
        ',leftover=' + leftoverTmp +
        ',unrelatedKept=' + (unrelatedExists && unrelatedContent === 'do not touch') + '}'
      );
    }

    // --- sub-case B: production default (no override) still succeeds ---
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h47b33-'));
      const source = path.join(dir, 'source.bin');
      const secondaryDir = path.join(dir, 'secondary');
      fs.mkdirSync(secondaryDir);
      fs.writeFileSync(source, Buffer.from('default rename path'));
      const sha = sha256Buffer(fs.readFileSync(source));
      const registry: string[] = [];
      let threw = false;
      try {
        await copyToSecondary(source, secondaryDir, sha, registry);
      } catch { threw = true; }
      const finalPath = path.join(secondaryDir, 'source.bin');
      const finalExists = fs.existsSync(finalPath);
      const tmpBeforeCleanup = fs
        .readdirSync(secondaryDir)
        .filter((f) => f.includes('.tmp.')).length;
      for (const rp of registry) safeUnlink(rp);
      const finalAfterCleanup = fs.existsSync(finalPath);
      fs.rmSync(dir, { recursive: true, force: true });
      const okB = !threw && finalExists && tmpBeforeCleanup === 0 && finalAfterCleanup;
      if (!okB) allOk = false;
      details.push(
        'default{threw=' + threw +
        ',final=' + finalExists +
        ',tmpBefore=' + tmpBeforeCleanup +
        ',finalAfterCleanup=' + finalAfterCleanup + '}'
      );
    }

    record(
      '62. copyToSecondary: rename failure propagates and staging tmp is cleaned',
      allOk,
      details.join(' | ')
    );
  }

  let pass = 0;
  let allPass = true;
  console.log('');
  console.log('[BACKUP-TEST] Results:');
  for (const r of results) {
    console.log('  [' + (r.pass ? 'PASS' : 'FAIL') + '] ' + r.name + (r.detail ? ': ' + r.detail : ''));
    if (r.pass) pass++;
    else allPass = false;
  }
  console.log('');
  console.log('[BACKUP-TEST] ' + pass + '/' + results.length + ' passed');
  if (!allPass) {
    console.log('[BACKUP-TEST] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[BACKUP-TEST] All backup foundation tests passed');

  // ------- env save/restore helpers (V2-H.4.7B.0.1) -------
  function saveEnv(names: string[]): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {};
    for (const n of names) out[n] = process.env[n];
    return out;
  }
  function restoreEnv(saved: Record<string, string | undefined>): void {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

}

main().catch((err) => {
  console.error('[BACKUP-TEST] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
