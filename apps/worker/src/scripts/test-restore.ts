/**
 * V2-H.4.4 — focused offline tests for the restore foundation.
 *
 * Behavioural where possible. No DB required. No network. No Temporal.
 * The dynamic end-to-end drill is run separately from the terminal.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

import { loadRestoreConfig, summarizeTarget } from '../backup/restore-config';
import { encryptBuffer, decryptBlob, parseEncryptionKey } from '../backup/crypto';
import { writeManifest, readManifest } from '../backup/manifest';
import { sha256Buffer } from '../backup/checksum';
import { verifyArtifact } from '../backup/verify';
import type { BackupManifest } from '../backup/types';
import { pgRestoreInvocation, runPgRestore, runRestore } from '../backup/restore-engine';
import { runRestoreCli } from '../backup/restore-cli';
import type { RestoreConfig, RestoreReport } from '../backup/restore-types';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}
const results: Result[] = [];
function record(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail });
}

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function baseEnv(): Record<string, string> {
  return {
    RESTORE_TARGET_ENV: 'disposable',
    RESTORE_TARGET_URL: 'postgres://postgres:test@localhost:55555/test_restore_1',
    RESTORE_ARTIFACT_DIR: '/tmp/v2h44-artifacts-test',
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    DATABASE_URL: '',
  };
}

function freshManifest(overrides: Partial<BackupManifest> & { backup_id: string }): BackupManifest {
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
    scope: { schemas: ['app'], include_roles: false, include_auth: false },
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

async function main(): Promise<void> {
  // ------- destination guard -------

  // 1. missing RESTORE_TARGET_ENV
  withEnv({ ...baseEnv(), RESTORE_TARGET_ENV: undefined }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('1. missing RESTORE_TARGET_ENV refused', threw, threw ? 'threw' : 'no throw');
  });

  // 2. env not "disposable"
  withEnv({ ...baseEnv(), RESTORE_TARGET_ENV: 'production' }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('2. RESTORE_TARGET_ENV=production refused', threw, threw ? 'threw' : 'no throw');
  });

  // 3. URL does not use postgres scheme
  withEnv({ ...baseEnv(), RESTORE_TARGET_URL: 'http://example.com/db' }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('3. non-postgres URL refused', threw, threw ? 'threw' : 'no throw');
  });

  // 4. db name not disposable
  withEnv({ ...baseEnv(), RESTORE_TARGET_URL: 'postgres://u:p@localhost:55555/agentic' }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('4. db name "agentic" refused', threw, threw ? 'threw' : 'no throw');
  });

  // 5. host contains "prod"
  withEnv({ ...baseEnv(), RESTORE_TARGET_URL: 'postgres://u:p@prod-db.example.com:5432/test_x' }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('5. host containing "prod" refused', threw, threw ? 'threw' : 'no throw');
  });

  // 6. host contains "shared"
  withEnv({ ...baseEnv(), RESTORE_TARGET_URL: 'postgres://u:p@shared-db.local:5432/test_x' }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('6. host containing "shared" refused', threw, threw ? 'threw' : 'no throw');
  });

  // 7. matches DATABASE_URL
  withEnv(
    {
      ...baseEnv(),
      DATABASE_URL: 'postgres://postgres:test@localhost:5432/test_restore_1',
      RESTORE_TARGET_URL: 'postgres://postgres:test@localhost:5432/test_restore_1',
    },
    () => {
      let threw = false;
      try { loadRestoreConfig(); } catch { threw = true; }
      record('7. target matching DATABASE_URL refused', threw, threw ? 'threw' : 'no throw');
    }
  );

  // 8. valid disposable config loads
  withEnv(baseEnv(), () => {
    let ok = false;
    let detail = '';
    try {
      const cfg = loadRestoreConfig();
      ok = cfg.targetEnv === 'disposable' && cfg.allowNonempty === false;
      detail = 'env=' + cfg.targetEnv + ' keylen=' + cfg.encryptionKey.length;
    } catch (e) {
      detail = e instanceof Error ? e.message : String(e);
    }
    record('8. valid disposable config loads', ok, detail);
  });

  // 9. missing encryption key
  withEnv({ ...baseEnv(), BACKUP_ENCRYPTION_KEY: undefined }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('9. missing BACKUP_ENCRYPTION_KEY refused', threw, threw ? 'threw' : 'no throw');
  });

  // 10. wrong length key
  withEnv(
    { ...baseEnv(), BACKUP_ENCRYPTION_KEY: Buffer.from('short').toString('base64') },
    () => {
      let threw = false;
      try { loadRestoreConfig(); } catch { threw = true; }
      record('10. wrong-length key refused', threw, threw ? 'threw' : 'no throw');
    }
  );

  // 11. summarizeTarget shape
  {
    const s = summarizeTarget('postgres://u:p@localhost:5555/test_db');
    record(
      '11. summarizeTarget reports host and db',
      s.host === 'localhost:5555' && s.db === 'test_db',
      JSON.stringify(s)
    );
  }

  // ------- preflight verify -------

  // 12. verifyArtifact rejects missing file
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h44-t-'));
    const id = 'bkp-test';
    const m = freshManifest({ backup_id: id });
    writeManifest(path.join(dir, id + '.manifest.json'), m);
    const r = await verifyArtifact(
      path.join(dir, id + '.dump.enc'), // does not exist
      path.join(dir, id + '.manifest.json'),
      crypto.randomBytes(32),
      false
    );
    record('12. verifyArtifact rejects missing artifact', !r.ok, String(r.reason));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 13. verifyArtifact detects SHA mismatch
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h44-t-'));
    const id = 'bkp-test';
    const key = crypto.randomBytes(32);
    const plain = Buffer.from('some dump content for manifest test');
    const enc = encryptBuffer(plain, key);
    fs.writeFileSync(path.join(dir, id + '.dump.enc'), enc.blob);
    const m = freshManifest({ backup_id: id });
    m.artifacts.dump_plain.sha256 = sha256Buffer(plain);
    m.artifacts.dump_plain.bytes = plain.length;
    m.artifacts.dump_encrypted.sha256 = sha256Buffer(enc.blob);
    m.artifacts.dump_encrypted.bytes = enc.blob.length;
    writeManifest(path.join(dir, id + '.manifest.json'), m);
    // corrupt encrypted file by one byte
    const p = path.join(dir, id + '.dump.enc');
    const b = fs.readFileSync(p);
    b[b.length - 1] ^= 0x01;
    fs.writeFileSync(p, b);
    const r = await verifyArtifact(
      p,
      path.join(dir, id + '.manifest.json'),
      key,
      false
    );
    record('13. verifyArtifact detects encrypted corruption', !r.ok, String(r.reason));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 14. verifyArtifact deep rejects wrong key
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h44-t-'));
    const id = 'bkp-test';
    const key = crypto.randomBytes(32);
    const wrongKey = crypto.randomBytes(32);
    const plain = Buffer.from('deep verify wrong key test');
    const enc = encryptBuffer(plain, key);
    fs.writeFileSync(path.join(dir, id + '.dump.enc'), enc.blob);
    const m = freshManifest({ backup_id: id });
    m.artifacts.dump_plain.sha256 = sha256Buffer(plain);
    m.artifacts.dump_plain.bytes = plain.length;
    m.artifacts.dump_encrypted.sha256 = sha256Buffer(enc.blob);
    m.artifacts.dump_encrypted.bytes = enc.blob.length;
    writeManifest(path.join(dir, id + '.manifest.json'), m);
    const r = await verifyArtifact(
      path.join(dir, id + '.dump.enc'),
      path.join(dir, id + '.manifest.json'),
      wrongKey,
      true
    );
    record('14. verifyArtifact --deep rejects wrong key', !r.ok, String(r.reason));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ------- manifest contract -------

  // 15. readManifest rejects unsupported version
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h44-t-'));
    const p = path.join(dir, 'bad.manifest.json');
    fs.writeFileSync(p, JSON.stringify({ manifest_version: 2 }));
    let threw = false;
    try { readManifest(p); } catch { threw = true; }
    record('15. manifest rejects manifest_version 2', threw, threw ? 'threw' : 'no throw');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 16. manifest round-trip
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h44-t-'));
    const m = freshManifest({ backup_id: 'bkp-roundtrip' });
    const p = path.join(dir, m.backup_id + '.manifest.json');
    writeManifest(p, m);
    const back = readManifest(p);
    record('16. manifest write/read round-trip', back.backup_id === m.backup_id, 'ok');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ------- crypto -------

  // 17. decrypt round-trip
  {
    const key = crypto.randomBytes(32);
    const plain = Buffer.from('decryption round trip');
    const { blob } = encryptBuffer(plain, key);
    const back = decryptBlob(blob, key);
    record('17. decrypt round-trip', back.equals(plain), 'ok');
  }

  // 18. GCM rejects tampered tag
  {
    const key = crypto.randomBytes(32);
    const { blob } = encryptBuffer(Buffer.from('x'), key);
    const tampered = Buffer.from(blob);
    tampered[20] ^= 0xff; // inside tag
    let threw = false;
    try { decryptBlob(tampered, key); } catch { threw = true; }
    record('18. GCM rejects tampered tag', threw, threw ? 'threw' : 'no throw');
  }

  // 19. parseEncryptionKey rejects wrong length
  {
    let threw = false;
    try { parseEncryptionKey(Buffer.from('short').toString('base64')); }
    catch { threw = true; }
    record('19. parseEncryptionKey rejects short key', threw, threw ? 'threw' : 'no throw');
  }

  // 20. parseEncryptionKey accepts 32-byte key
  {
    const k = parseEncryptionKey(crypto.randomBytes(32).toString('base64'));
    record('20. parseEncryptionKey accepts 32-byte key', k.length === 32, 'len=' + k.length);
  }

  // 21. RESTORE_ALLOW_NONEMPTY=1 flips allowNonempty
  withEnv({ ...baseEnv(), RESTORE_ALLOW_NONEMPTY: '1' }, () => {
    let ok = false;
    try {
      const cfg = loadRestoreConfig();
      ok = cfg.allowNonempty === true;
    } catch {
      // ignore
    }
    record('21. RESTORE_ALLOW_NONEMPTY=1 enables override', ok, 'ok');
  });

  // 22. container mode requires container-conn
  withEnv(
    {
      ...baseEnv(),
      RESTORE_PG_RESTORE_CONTAINER: 'pg-container',
      RESTORE_PG_RESTORE_CONTAINER_CONN: undefined,
    },
    () => {
      let threw = false;
      try { loadRestoreConfig(); } catch { threw = true; }
      record('22. container mode without conn refused', threw, threw ? 'threw' : 'no throw');
    }
  );

  // 23. extra protected host substrings honored
  withEnv(
    {
      ...baseEnv(),
      RESTORE_TARGET_URL: 'postgres://u:p@special-db.local:5432/test_x',
      RESTORE_PROTECTED_HOSTS: 'special',
    },
    () => {
      let threw = false;
      try { loadRestoreConfig(); } catch { threw = true; }
      record('23. extra protected host substring honored', threw, threw ? 'threw' : 'no throw');
    }
  );

  // 24. artifact dir must be absolute
  withEnv({ ...baseEnv(), RESTORE_ARTIFACT_DIR: 'relative/path' }, () => {
    let threw = false;
    try { loadRestoreConfig(); } catch { threw = true; }
    record('24. relative RESTORE_ARTIFACT_DIR refused', threw, threw ? 'threw' : 'no throw');
  });

  // ------- pgRestoreInvocation: pure command-construction tests -------
  {
    const makeCfg = (overrides: Partial<RestoreConfig>): RestoreConfig => ({
      targetEnv: 'disposable',
      targetUrl: 'postgres://u:p@localhost:5432/test_db',
      artifactDir: '/tmp/v2h44-artifacts-test',
      artifactId: null,
      encryptionKey: Buffer.alloc(32),
      pgRestoreMode: 'native',
      pgRestorePath: 'pg_restore',
      pgRestoreContainer: null,
      pgRestoreContainerConn: null,
      pgRestoreTimeoutMs: 30 * 60 * 1000,
      allowNonempty: false,
      extraProtectedHosts: [],
      repoRoot: '/tmp/repo',
      ...overrides,
    });

    // Test 25 - native executable selection
    {
      const inv = pgRestoreInvocation(
        makeCfg({ pgRestoreMode: 'native', pgRestorePath: '/usr/local/bin/pg_restore' }),
        '/tmp/plain.dump',
        'postgres://u:p@localhost:5432/test_db'
      );
      const expectedPath: string = '/usr/local/bin/pg_restore';
      const cmd: string = inv.cmd;
      const ok = cmd === expectedPath
        && cmd !== 'docker'
        && inv.useStdin === false;
      record(
        '25. pgRestoreInvocation native: uses configured pg_restore executable',
        ok,
        'cmd=' + inv.cmd + ' useStdin=' + inv.useStdin
      );
    }

    // Test 26 - native argument structure
    {
      const targetUrl = 'postgres://u:p@db.internal:5432/test_restore_x';
      const plainPath = '/tmp/plain.dump';
      const inv = pgRestoreInvocation(
        makeCfg({ pgRestoreMode: 'native', pgRestorePath: 'pg_restore' }),
        plainPath,
        targetUrl
      );
      const commonOk = inv.args.length === 6
        && inv.args[0] === '--no-owner'
        && inv.args[1] === '--no-privileges'
        && inv.args[2] === '--clean'
        && inv.args[3] === '--if-exists';
      const dbnameOk = inv.args[4] === '--dbname=' + targetUrl;
      const pathOk = inv.args[5] === plainPath;
      const useStdinOk = inv.useStdin === false;
      const ok = commonOk && dbnameOk && pathOk && useStdinOk;
      record(
        '26. pgRestoreInvocation native: common flags + --dbname + plaintext path',
        ok,
        'common=' + commonOk + ' dbname=' + dbnameOk + ' path=' + pathOk + ' useStdin=' + inv.useStdin
      );
    }

    // Test 27 - container invocation structure
    {
      const inv = pgRestoreInvocation(
        makeCfg({
          pgRestoreMode: 'container',
          pgRestorePath: '/usr/bin/pg_restore',
          pgRestoreContainer: 'pg-container',
          pgRestoreContainerConn: 'postgres://u:p@container-db:5432/db',
        }),
        '/tmp/plain.dump',
        'postgres://ignored-target:5432/db'
      );
      const ok =
        inv.cmd === 'docker' &&
        inv.args[0] === 'exec' &&
        inv.args[1] === '-i' &&
        inv.args[2] === 'pg-container' &&
        inv.args[3] === '/usr/bin/pg_restore' &&
        inv.useStdin === true &&
        inv.args.includes('--dbname=postgres://u:p@container-db:5432/db') &&
        !inv.args.includes('/tmp/plain.dump');
      record(
        '27. pgRestoreInvocation container: docker exec -i, no positional file',
        ok,
        'cmd=' + inv.cmd + ' useStdin=' + inv.useStdin + ' argsN=' + inv.args.length
      );
    }

    // Test 28 - path with spaces preserved as single array element
    {
      const pathWithSpace = '/tmp/my dir/plain.dump';
      const inv = pgRestoreInvocation(
        makeCfg({ pgRestoreMode: 'native', pgRestorePath: 'pg_restore' }),
        pathWithSpace,
        'postgres://u:p@localhost:5432/test_db'
      );
      const pathElementOk = inv.args.includes(pathWithSpace);
      const noShellJoin = inv.args.every((a) => !a.includes('--no-owner --no-privileges'));
      const ok = pathElementOk && noShellJoin;
      record(
        '28. pgRestoreInvocation: path with spaces preserved as single array element',
        ok,
        'hasPath=' + pathElementOk + ' noShellJoin=' + noShellJoin
      );
    }

    // Test 29 - mode-specific configuration isolation
    {
      const nativeInv = pgRestoreInvocation(
        makeCfg({
          pgRestoreMode: 'native',
          pgRestorePath: 'pg_restore',
          pgRestoreContainer: 'should-not-be-used',
          pgRestoreContainerConn: 'should-not-be-used',
        }),
        '/tmp/p.dump',
        'postgres://u:p@host:5432/db'
      );
      const nativeUsesTargetUrl = nativeInv.args.includes('--dbname=postgres://u:p@host:5432/db');
      const nativeIgnoresContainer = !nativeInv.args.some((a) => a.includes('should-not-be-used'));

      const containerInv = pgRestoreInvocation(
        makeCfg({
          pgRestoreMode: 'container',
          pgRestorePath: 'pg_restore',
          pgRestoreContainer: 'c1',
          pgRestoreContainerConn: 'postgres://u:p@inside:5432/db',
        }),
        '/tmp/p.dump',
        'postgres://u:p@outside:5432/db'
      );
      const containerUsesContainerConn = containerInv.args.includes('--dbname=postgres://u:p@inside:5432/db');
      const containerIgnoresTargetUrl = !containerInv.args.some((a) => a.includes('outside'));

      const ok = nativeUsesTargetUrl && nativeIgnoresContainer
        && containerUsesContainerConn && containerIgnoresTargetUrl;
      record(
        '29. pgRestoreInvocation: native uses targetUrl, container uses containerConn',
        ok,
        'nTarget=' + nativeUsesTargetUrl + ' nIgnoreContainer=' + nativeIgnoresContainer
          + ' cConn=' + containerUsesContainerConn + ' cIgnoreTarget=' + containerIgnoresTargetUrl
      );
    }
  }

  // ------- runPgRestore: bounded subprocess behavior tests -------
  {
    const writeScript = (dir: string, name: string, body: string): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, '#!/bin/sh\n' + body + '\n');
      fs.chmodSync(p, 0o755);
      return p;
    };

    const makeNativeCfg = (overrides: Partial<RestoreConfig>): RestoreConfig => ({
      targetEnv: 'disposable',
      targetUrl: 'postgres://u:p@localhost:5432/test_db',
      artifactDir: '/tmp/v2h44-artifacts-test',
      artifactId: null,
      encryptionKey: Buffer.alloc(32),
      pgRestoreMode: 'native',
      pgRestorePath: 'pg_restore',
      pgRestoreContainer: null,
      pgRestoreContainerConn: null,
      pgRestoreTimeoutMs: 30 * 60 * 1000,
      allowNonempty: false,
      extraProtectedHosts: [],
      repoRoot: '/tmp/repo',
      ...overrides,
    });

    // Test 30 - native success
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h441-'));
      const script = writeScript(dir, 'fake-restore.sh', 'exit 0');
      const plain = path.join(dir, 'plain.dump');
      fs.writeFileSync(plain, 'fake dump');
      let threw = false;
      try {
        await runPgRestore(
          makeNativeCfg({ pgRestoreMode: 'native', pgRestorePath: script }),
          plain,
          'postgres://u:p@localhost:5432/test_db'
        );
      } catch { threw = true; }
      fs.rmSync(dir, { recursive: true, force: true });
      record('30. runPgRestore native: exit 0 resolves', threw === false, 'threw=' + threw);
    }

    // Test 31 - container success with stdin streaming
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h441-'));
      const script = writeScript(dir, 'fake-restore.sh',
        'cat > /tmp/v2h441-stdin-' + process.pid + '.txt; exit 0');
      const stdinFile = '/tmp/v2h441-stdin-' + process.pid + '.txt';
      if (fs.existsSync(stdinFile)) fs.unlinkSync(stdinFile);
      const plain = path.join(dir, 'plain.dump');
      const content = 'streamed-plaintext-' + Date.now();
      fs.writeFileSync(plain, content);
      const dockerShim = path.join(dir, 'docker');
      fs.writeFileSync(dockerShim, '#!/bin/sh\nshift; shift; shift; exec "$@"\n');
      fs.chmodSync(dockerShim, 0o755);
      const origPath = process.env.PATH;
      process.env.PATH = dir + ':' + (origPath ?? '');
      let threw = false;
      try {
        await runPgRestore(
          makeNativeCfg({
            pgRestoreMode: 'container',
            pgRestorePath: script,
            pgRestoreContainer: 'c1',
            pgRestoreContainerConn: 'postgres://u:p@inside:5432/db',
          }),
          plain,
          'postgres://ignored:5432/db'
        );
      } catch { threw = true; }
      process.env.PATH = origPath;
      const stdinContent = fs.existsSync(stdinFile) ? fs.readFileSync(stdinFile, 'utf8') : '';
      if (fs.existsSync(stdinFile)) fs.unlinkSync(stdinFile);
      fs.rmSync(dir, { recursive: true, force: true });
      const ok = threw === false && stdinContent === content;
      record('31. runPgRestore container: stdin streamed to child', ok,
        'threw=' + threw + ' match=' + (stdinContent === content));
    }

    // Test 32 - non-zero exit fails
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h441-'));
      const script = writeScript(dir, 'fake-restore.sh', 'exit 3');
      const plain = path.join(dir, 'plain.dump');
      fs.writeFileSync(plain, 'x');
      let msg = '';
      try {
        await runPgRestore(
          makeNativeCfg({ pgRestoreMode: 'native', pgRestorePath: script }),
          plain,
          'postgres://u:p@localhost:5432/test_db'
        );
      } catch (err) { msg = err instanceof Error ? err.message : String(err); }
      fs.rmSync(dir, { recursive: true, force: true });
      record('32. runPgRestore: non-zero exit rejects with code',
        /pg_restore exited code=3/.test(msg), 'msg=' + msg.slice(0, 80));
    }

    // Test 33 - missing binary spawn failure
    {
      const plain = '/tmp/v2h441-noexist.dump';
      let msg = '';
      try {
        await runPgRestore(
          makeNativeCfg({ pgRestoreMode: 'native', pgRestorePath: '/nonexistent/pg_restore-xyz' }),
          plain,
          'postgres://u:p@localhost:5432/test_db'
        );
      } catch (err) { msg = err instanceof Error ? err.message : String(err); }
      record('33. runPgRestore: missing binary rejects with spawn failure',
        /pg_restore spawn failed/.test(msg), 'msg=' + msg.slice(0, 80));
    }

    // Test 34 - stderr captured and propagated
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h441-'));
      const script = writeScript(dir, 'fake-restore.sh',
        'echo "diagnostic-msg-xyz" >&2; exit 1');
      const plain = path.join(dir, 'plain.dump');
      fs.writeFileSync(plain, 'x');
      let msg = '';
      try {
        await runPgRestore(
          makeNativeCfg({ pgRestoreMode: 'native', pgRestorePath: script }),
          plain,
          'postgres://u:p@localhost:5432/test_db'
        );
      } catch (err) { msg = err instanceof Error ? err.message : String(err); }
      fs.rmSync(dir, { recursive: true, force: true });
      record('34. runPgRestore: stderr propagated in failure message',
        msg.includes('diagnostic-msg-xyz'), 'msg=' + msg.slice(0, 120));
    }

    // Test 35 - timeout
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h441-'));
      const script = writeScript(dir, 'fake-restore.sh', 'exec sleep 30');
      const plain = path.join(dir, 'plain.dump');
      fs.writeFileSync(plain, 'x');
      let msg = '';
      const t0 = Date.now();
      try {
        await runPgRestore(
          makeNativeCfg({ pgRestoreMode: 'native', pgRestorePath: script, pgRestoreTimeoutMs: 200 }),
          plain,
          'postgres://u:p@localhost:5432/test_db'
        );
      } catch (err) { msg = err instanceof Error ? err.message : String(err); }
      const dt = Date.now() - t0;
      fs.rmSync(dir, { recursive: true, force: true });
      record('35. runPgRestore: timeout rejects and terminates',
        /pg_restore timed out/.test(msg) && dt < 5000, 'msg=' + msg.slice(0, 60) + ' dt=' + dt);
    }

    // Test 36 - SIGKILL escalation (deterministic)
    //
    // Shell installs SIG_IGN on SIGTERM synchronously and stays alive as
    // the direct child of spawn (no exec). timeoutMs=1000 ensures the trap
    // is installed before SIGTERM arrives (shell startup on macOS can take
    // 100-250ms; 1000ms is ample margin). SIGTERM at 1000ms is ignored;
    // SIGKILL at 1000 + 5000 = 6000ms terminates the shell.
    // dt in (5000, 9000) proves SIGKILL fired specifically: a SIGTERM-
    // terminated child would produce dt near timeoutMs (1000ms), not 6000ms.
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h441-'));
      const script = writeScript(dir, 'fake-restore.sh',
        "trap '' TERM\nwhile :; do sleep 1; done");
      const plain = path.join(dir, 'plain.dump');
      fs.writeFileSync(plain, 'x');
      let msg = '';
      const t0 = Date.now();
      try {
        await runPgRestore(
          makeNativeCfg({ pgRestoreMode: 'native', pgRestorePath: script, pgRestoreTimeoutMs: 1000 }),
          plain,
          'postgres://u:p@localhost:5432/test_db'
        );
      } catch (err) { msg = err instanceof Error ? err.message : String(err); }
      const dt = Date.now() - t0;
      fs.rmSync(dir, { recursive: true, force: true });
      const ok =
        /pg_restore timed out/.test(msg)
        && /signal=SIGKILL/.test(msg)
        && dt > 5000
        && dt < 9000;
      record(
        '36. runPgRestore: SIGTERM-ignoring child escalated to SIGKILL',
        ok,
        msg.slice(0, 80) + ' dt=' + dt
      );
    }
    // Test 37 - invalid RESTORE_PG_RESTORE_TIMEOUT_MS rejected
    {
      const saved = process.env.RESTORE_PG_RESTORE_TIMEOUT_MS;
      process.env.RESTORE_PG_RESTORE_TIMEOUT_MS = 'not-a-number';
      let threw = false;
      try { loadRestoreConfig(); } catch { threw = true; }
      if (saved === undefined) delete process.env.RESTORE_PG_RESTORE_TIMEOUT_MS;
      else process.env.RESTORE_PG_RESTORE_TIMEOUT_MS = saved;
      record('37. config: non-numeric RESTORE_PG_RESTORE_TIMEOUT_MS rejected',
        threw, threw ? 'threw' : 'no throw');
    }

    // Test 38 - default 30 min when unset
    {
      const saved = process.env.RESTORE_PG_RESTORE_TIMEOUT_MS;
      delete process.env.RESTORE_PG_RESTORE_TIMEOUT_MS;
      // Set required env vars for loadRestoreConfig
      const savedEnv = {
        RESTORE_TARGET_ENV: process.env.RESTORE_TARGET_ENV,
        RESTORE_TARGET_URL: process.env.RESTORE_TARGET_URL,
        RESTORE_ARTIFACT_DIR: process.env.RESTORE_ARTIFACT_DIR,
        BACKUP_ENCRYPTION_KEY: process.env.BACKUP_ENCRYPTION_KEY,
      };
      process.env.RESTORE_TARGET_ENV = 'disposable';
      process.env.RESTORE_TARGET_URL = 'postgres://u:p@localhost:55555/test_restore_1';
      process.env.RESTORE_ARTIFACT_DIR = '/tmp/v2h44-artifacts-test';
      process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
      let value = -1;
      try {
        const cfg = loadRestoreConfig();
        value = cfg.pgRestoreTimeoutMs;
      } catch { /* fall through */ }
      if (saved !== undefined) process.env.RESTORE_PG_RESTORE_TIMEOUT_MS = saved;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      record('38. config: RESTORE_PG_RESTORE_TIMEOUT_MS default 30 min',
        value === 30 * 60 * 1000, 'value=' + value);
    }

    // Test 39 - timeout message includes configured timeoutMs
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h441-'));
      const script = writeScript(dir, 'fake-restore.sh', 'exec sleep 30');
      const plain = path.join(dir, 'plain.dump');
      fs.writeFileSync(plain, 'x');
      let msg = '';
      try {
        await runPgRestore(
          makeNativeCfg({ pgRestoreMode: 'native', pgRestorePath: script, pgRestoreTimeoutMs: 333 }),
          plain,
          'postgres://u:p@localhost:5432/test_db'
        );
      } catch (err) { msg = err instanceof Error ? err.message : String(err); }
      fs.rmSync(dir, { recursive: true, force: true });
      record('39. runPgRestore: timeout message includes configured ms',
        msg.includes('333ms'), 'msg=' + msg.slice(0, 60));
    }
  }

  // ------- Test 40: runRestore orchestration, pg_restore timeout -------
  //
  // Exercises real runRestore: preflight verifyArtifact, decrypt,
  // runPgRestore (times out, SIGKILL at ~6s), failureReport return,
  // and plaintext cleanup in the pg_restore finally block.
  // Uses test-only RestoreTargetOps to skip real DB calls.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2h44-pipeline-'));
    const savedRestoreDirs = new Set(
      fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('v2h44-restore-'))
    );
    try {
      const id = 'pipeline-' + Date.now();
      const plainBytes = Buffer.from('pipeline-plaintext-' + id);
      const key = Buffer.alloc(32);
      const enc = encryptBuffer(plainBytes, key);
      const encryptedPath = path.join(dir, id + '.dump.enc');
      const manifestPath = path.join(dir, id + '.manifest.json');
      fs.writeFileSync(encryptedPath, enc.blob);
      const manifest = freshManifest({ backup_id: id });
      manifest.artifacts.dump_plain.sha256 = sha256Buffer(plainBytes);
      manifest.artifacts.dump_plain.bytes = plainBytes.length;
      manifest.artifacts.dump_encrypted.sha256 = sha256Buffer(enc.blob);
      manifest.artifacts.dump_encrypted.bytes = enc.blob.length;
      writeManifest(manifestPath, manifest);

      const script = path.join(dir, 'fake-restore.sh');
      fs.writeFileSync(
        script,
        "#!/bin/sh\ntrap '' TERM\nwhile :; do sleep 1; done\n"
      );
      fs.chmodSync(script, 0o755);

      // Local config builder (makeNativeCfg is block-scoped to tests 30-39).
      const makeCfg40 = (overrides: Partial<RestoreConfig>): RestoreConfig => ({
        targetEnv: 'disposable',
        targetUrl: 'postgres://u:p@localhost:5432/test_db',
        artifactDir: '/tmp/v2h44-artifacts-test',
        artifactId: null,
        encryptionKey: Buffer.alloc(32),
        pgRestoreMode: 'native',
        pgRestorePath: 'pg_restore',
        pgRestoreContainer: null,
        pgRestoreContainerConn: null,
        pgRestoreTimeoutMs: 30 * 60 * 1000,
        allowNonempty: false,
        extraProtectedHosts: [],
        repoRoot: '/tmp/repo',
        ...overrides,
      });
      const cfg = makeCfg40({
        pgRestoreMode: 'native',
        pgRestorePath: script,
        pgRestoreTimeoutMs: 1000,
        artifactDir: dir,
        artifactId: id,
      });

      const report = await runRestore(cfg, {
        migrationsDir: '/tmp/v2h44-unused-migrations',
        testOnlyTargetOps: {
          probe: async () => ({ nonempty: false, reason: 'stub: clean' }),
          ensureVector: async () => {},
          runValidations: async () => [],
        },
      });

      const failed = report.restore_status === 'failed';
      const reasonMatched = report.reason === 'pg_restore failed';
      const pgRestoreStep = report.steps.find((s) => s.name === 'pg_restore');
      const timeoutInStep =
        pgRestoreStep?.ok === false &&
        /timed out after 1000ms \(signal=SIGKILL\)/.test(pgRestoreStep.detail);

      const afterDirs = new Set(
        fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('v2h44-restore-'))
      );
      const noLeftoverPlaintext = [...afterDirs].every((d) =>
        savedRestoreDirs.has(d)
      );

      record(
        '40. runRestore: pg_restore timeout -> failed report + plaintext cleanup',
        failed && reasonMatched && !!timeoutInStep && noLeftoverPlaintext,
        'failed=' + failed +
          ' reason=' + reasonMatched +
          ' timeout=' + !!timeoutInStep +
          ' cleaned=' + noLeftoverPlaintext
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ------- Test 41-44: runRestoreCli exit-code propagation -------
  //
  // Exercises the extracted CLI runner (src/backup/restore-cli.ts) with an
  // injected restoreFn. Production restore.ts passes the real runRestore;
  // these tests pass fake reports to verify the exit-code mapping and the
  // exception-propagation contract (main().catch exits 1 on throw).
  {
    const makeReport = (overrides: Partial<RestoreReport>): RestoreReport => ({
      restore_status: 'failed',
      backup_id: 'fake-id',
      target_env: 'disposable',
      target_host: 'localhost:55555',
      target_db: 'test_restore_1',
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      steps: [],
      reason: null,
      ...overrides,
    });

    const savedEnv: Record<string, string | undefined> = {};
    const envKeys = [
      'RESTORE_TARGET_ENV',
      'RESTORE_TARGET_URL',
      'RESTORE_ARTIFACT_DIR',
      'BACKUP_ENCRYPTION_KEY',
      'DATABASE_URL',
      'RESTORE_ARTIFACT_ID',
    ];
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env.RESTORE_TARGET_ENV = 'disposable';
    process.env.RESTORE_TARGET_URL =
      'postgres://postgres:test@localhost:55555/test_restore_1';
    process.env.RESTORE_ARTIFACT_DIR = '/tmp/v2h44-artifacts-test';
    process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    process.env.DATABASE_URL = '';
    delete process.env.RESTORE_ARTIFACT_ID;

    try {
      // Test 41: ok report -> exit 0
      {
        const code = await runRestoreCli({
          restoreFn: async () =>
            makeReport({ restore_status: 'ok', reason: null }),
          argv: ['node', 'restore'],
        });
        record(
          '41. runRestoreCli: ok report -> exit 0',
          code === 0,
          'code=' + code
        );
      }

      // Test 42: failed report -> exit 1
      {
        const code = await runRestoreCli({
          restoreFn: async () =>
            makeReport({ restore_status: 'failed', reason: 'preflight failed' }),
          argv: ['node', 'restore'],
        });
        record(
          '42. runRestoreCli: failed report -> exit 1',
          code === 1,
          'code=' + code
        );
      }

      // Test 43: pg_restore timeout report -> exit 1
      {
        const code = await runRestoreCli({
          restoreFn: async () =>
            makeReport({
              restore_status: 'failed',
              reason: 'pg_restore failed',
              steps: [
                {
                  name: 'pg_restore',
                  ok: false,
                  detail: 'pg_restore timed out after 1000ms (signal=SIGKILL)',
                  duration_ms: 6000,
                },
              ],
            }),
          argv: ['node', 'restore'],
        });
        record(
          '43. runRestoreCli: pg_restore timeout report -> exit 1',
          code === 1,
          'code=' + code
        );
      }

      // Test 44: exception propagates (main().catch exits 1)
      {
        let threw = false;
        try {
          await runRestoreCli({
            restoreFn: async () => {
              throw new Error('boom');
            },
            argv: ['node', 'restore'],
          });
        } catch {
          threw = true;
        }
        record(
          '44. runRestoreCli: exception propagates (main().catch exits 1)',
          threw,
          'threw=' + threw
        );
      }
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  }

  // ------- summary -------
  let pass = 0;
  let allPass = true;
  console.log('');
  console.log('[RESTORE-TEST] Results:');
  for (const r of results) {
    console.log(
      '  [' + (r.pass ? 'PASS' : 'FAIL') + '] ' + r.name + (r.detail ? ': ' + r.detail : '')
    );
    if (r.pass) pass++;
    else allPass = false;
  }
  console.log('');
  console.log('[RESTORE-TEST] ' + pass + '/' + results.length + ' passed');
  if (!allPass) {
    console.log('[RESTORE-TEST] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[RESTORE-TEST] All restore foundation tests passed');
}

main().catch((err) => {
  console.error('[RESTORE-TEST] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
