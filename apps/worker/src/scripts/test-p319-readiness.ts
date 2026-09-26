/**
 * Phase 3.19 — Increment 1 permanent test.
 *
 * Covers:
 *   1. GET /api/health -> 200
 *   2. Health response exact key set {status, service, ts}
 *   3. Health is DB-independent (isolated server with unreachable DB returns 200)
 *   4. GET /api/ready with reachable DB -> 200
 *   5. GET /api/ready with unreachable DB -> 503
 *   6. Ready 503 body is safe (no connection/error/secret info)
 *   7. Missing DATABASE_URL -> validateStartupEnv throws, mentions variable, no leak
 *   8. Existing unauthenticated routes unaffected
 *
 * Preconditions:
 *   - Running Next.js web server on NEXT_URL (default localhost:3000)
 *   - Parent process env contains .env values
 *
 * Run:
 *   ( cd apps/worker && npx ts-node --transpile-only src/scripts/test-p319-readiness.ts )
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';

const NEXT_URL = process.env.NEXT_URL || 'http://localhost:3000';
const ISOLATED_PORT = 3999;
const ISOLATED_URL = 'http://localhost:' + ISOLATED_PORT;
const ISOLATED_BAD_DB = 'postgresql://invalid:invalid@127.0.0.1:1/invalid';

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
  console.log('[' + (pass ? 'PASS' : 'FAIL') + '] ' + name + ' :: ' + detail);
}

async function httpGet(url: string, timeoutMs = 8000): Promise<{ status: number; text: string; json: unknown }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* leave null */ }
    return { status: res.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

async function httpStatus(method: string, url: string, timeoutMs = 8000): Promise<number> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, signal: ctrl.signal });
    return res.status;
  } finally {
    clearTimeout(timer);
  }
}

function checkExactKeys(obj: unknown, expected: string[]): { ok: boolean; extra: string[]; missing: string[] } {
  if (typeof obj !== 'object' || obj === null) {
    return { ok: false, extra: [], missing: expected.slice() };
  }
  const actual = Object.keys(obj as Record<string, unknown>);
  const extra = actual.filter((k) => expected.indexOf(k) === -1);
  const missing = expected.filter((k) => actual.indexOf(k) === -1);
  return { ok: extra.length === 0 && missing.length === 0, extra, missing };
}

async function waitForReady(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpGet(url + '/api/health', 5000);
      if (r.status === 200) return true;
    } catch { /* keep polling */ }
    await new Promise((s) => setTimeout(s, 500));
  }
  return false;
}

function killChild(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', finish);
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      finish();
    }, 4000);
  });
}

async function main(): Promise<void> {
  console.log('[P319] test-p319-readiness NEXT_URL=' + NEXT_URL + ' ISOLATED=' + ISOLATED_URL);

  // Tests 1 & 2 — health
  {
    const r = await httpGet(NEXT_URL + '/api/health');
    record('1. GET /api/health -> 200', r.status === 200, 'status=' + r.status);
    const ks = checkExactKeys(r.json, ['status', 'service', 'ts']);
    const j = r.json as { status?: string; service?: string; ts?: string } | null;
    const shapeOk = ks.ok && j?.status === 'ok' && j?.service === 'web' && typeof j?.ts === 'string';
    record('2. health exact key set {status,service,ts}', shapeOk,
      'extra=' + JSON.stringify(ks.extra) + ' missing=' + JSON.stringify(ks.missing));
  }

  // Test 4 — ready 200
  {
    const r = await httpGet(NEXT_URL + '/api/ready');
    const ks = checkExactKeys(r.json, ['status', 'service', 'ts']);
    const j = r.json as { status?: string; service?: string } | null;
    const ok = r.status === 200 && ks.ok && j?.status === 'ready' && j?.service === 'web';
    record('4. GET /api/ready (reachable DB) -> 200', ok, 'status=' + r.status);
  }

  // Test 8 — unauthenticated routes
  {
    const s1 = await httpStatus('POST', NEXT_URL + '/api/tasks');
    record('8a. POST /api/tasks unauth -> 401', s1 === 401, 'status=' + s1);
    const s2 = await httpStatus('GET', NEXT_URL + '/api/auth/me');
    record('8b. GET /api/auth/me unauth -> 401', s2 === 401, 'status=' + s2);
    const s3 = await httpStatus('GET', NEXT_URL + '/api/tasks/00000000-0000-0000-0000-000000000000');
    record('8c. GET /api/tasks/<uuid> unauth -> 401', s3 === 401, 'status=' + s3);
  }

  // Tests 3, 5, 6 — isolated server with unreachable DB
  let isolated: ChildProcess | null = null;
  const isoOut: string[] = [];
  const isoErr: string[] = [];
  try {
    const webDir = path.resolve(__dirname, '../../../web');
    const env: NodeJS.ProcessEnv = Object.assign({}, process.env, {
      PORT: String(ISOLATED_PORT),
      DATABASE_URL: ISOLATED_BAD_DB,
    });
    isolated = spawn('npx', ['next', 'dev', '-p', String(ISOLATED_PORT)], {
      cwd: webDir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    isolated.stdout?.on('data', (d) => isoOut.push(String(d)));
    isolated.stderr?.on('data', (d) => isoErr.push(String(d)));

    console.log('[P319] waiting for isolated next dev on :' + ISOLATED_PORT);
    const isReady = await waitForReady(ISOLATED_URL, 90000);
    record('3-pre. isolated server boots with unreachable DATABASE_URL', isReady,
      isReady ? 'reached /api/health' : 'did not boot; stdout=' + isoOut.join('').slice(0, 200) + ' stderr=' + isoErr.join('').slice(0, 200));

    if (isReady) {
      const h = await httpGet(ISOLATED_URL + '/api/health');
      record('3. GET /api/health on isolated (bad DB) server -> 200', h.status === 200, 'status=' + h.status);

      const rd = await httpGet(ISOLATED_URL + '/api/ready', 8000);
      record('5. GET /api/ready on isolated (bad DB) server -> 503', rd.status === 503, 'status=' + rd.status);

      const ks = checkExactKeys(rd.json, ['status', 'service', 'ts']);
      const j = rd.json as { status?: string } | null;
      const lc = rd.text.toLowerCase();
      const leakSubstrings = ['postgres://', 'invalid:invalid', 'password', 'econnrefused', 'stack', 'at /'];
      const leaks = leakSubstrings.filter((s) => lc.indexOf(s) !== -1);
      record('6. ready 503 body is safe', ks.ok && j?.status === 'not_ready' && leaks.length === 0,
        'extra=' + JSON.stringify(ks.extra) + ' missing=' + JSON.stringify(ks.missing) + ' leaks=' + JSON.stringify(leaks));
    } else {
      record('3. GET /api/health on isolated (bad DB) server -> 200', false, 'skipped — isolated did not boot');
      record('5. GET /api/ready on isolated (bad DB) server -> 503', false, 'skipped — isolated did not boot');
      record('6. ready 503 body is safe', false, 'skipped — isolated did not boot');
    }
  } finally {
    if (isolated) await killChild(isolated);
  }

  // Test 7 — env validation fail-fast (in-process, no subprocess)
  {
    const envModulePath = path.resolve(__dirname, '../../../web/lib/env.ts');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const envMod = require(envModulePath) as {
      validateStartupEnv: (env: NodeJS.ProcessEnv) => void;
    };

    let threw = false;
    let message = '';
    try {
      envMod.validateStartupEnv({
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-value',
        // DATABASE_URL intentionally omitted
      } as NodeJS.ProcessEnv);
    } catch (err) {
      threw = true;
      message = err instanceof Error ? err.message : String(err);
    }

    const mentions = message.indexOf('DATABASE_URL') !== -1;
    const leaks = message.indexOf('https://example.supabase.co') !== -1
                || message.indexOf('anon-test-value') !== -1;

    record('7a. missing DATABASE_URL -> validateStartupEnv throws', threw,
      'threw=' + threw + ' msg=' + message.slice(0, 150));
    record('7b. error mentions DATABASE_URL by name', mentions,
      'msg=' + message.slice(0, 200));
    record('7c. error does not leak provided values', !leaks,
      'leaks=' + leaks);
  }

  // Summary
  const failed = results.filter((r) => !r.pass);
  console.log('');
  console.log('[P319] ' + (results.length - failed.length) + '/' + results.length + ' passed');
  for (const f of failed) console.log('  FAIL: ' + f.name + ' :: ' + f.detail);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => { console.error('[P319] FATAL', err); process.exit(1); });
