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
import { isInside } from '../backup/config';
import { atomicRename, safeUnlink } from '../backup/paths';
import { copyToSecondary, verifySecondary } from '../backup/destination';
import { verifyArtifact } from '../backup/verify';
import { computeRetentionPlan, applyRetention } from '../backup/retention';
import { computeHealth } from '../backup/health';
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

  // ---- summary ----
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
}

main().catch((err) => {
  console.error('[BACKUP-TEST] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
