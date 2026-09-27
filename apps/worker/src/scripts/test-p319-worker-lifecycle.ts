/**
 * Phase 3.19 — Increment 2C-2 permanent worker lifecycle test.
 *
 * Dual-mode:
 *   Parent mode (no --scenario): orchestrates 12 isolated child scenarios
 *     serially, captures each child's stdout/stderr/exit, asserts lifecycle
 *     invariants, prints a summary, exits non-zero on any failure.
 *   Child mode (--scenario N): executes exactly one scenario and exits
 *     with the scenario's exit code.
 *
 * Scenarios 1-5,7 spawn the real worker entrypoint.
 * Scenarios 6,8-12 spawn this same file in child mode and use the
 * approved LifecycleOverrides seam from worker.ts.
 *
 * Preconditions:
 *   - Postgres reachable via DATABASE_URL
 *   - Temporal reachable at TEMPORAL_ADDRESS (default localhost:7233)
 *
 * Run:
 *   ( cd apps/worker && npx ts-node --transpile-only src/scripts/test-p319-worker-lifecycle.ts )
 *
 * No sleeps are used for synchronization. Bounded wall-clock timeouts are
 * used only as a safety net.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';

// ----------------------------------------------------------------
// Constants
// ----------------------------------------------------------------

const WORKER_ENTRY = path.resolve(__dirname, '../worker.ts');
const TEST_SCRIPT = path.resolve(__dirname, './test-p319-worker-lifecycle.ts');
const WORKER_CWD = path.resolve(__dirname, '../..');
const SCENARIO_TIMEOUT_MS = 60000;
const READY_TIMEOUT_MS = 25000;
const SIGNAL_EXIT_TIMEOUT_MS = 25000;
const KILL_GRACE_MS = 4000;

// ----------------------------------------------------------------
// Types
// ----------------------------------------------------------------

interface ScenarioResult {
  name: string;
  pass: boolean;
  detail: string;
}

interface ParsedLog {
  line: string;
  json: Record<string, unknown> | null;
}

interface ChildHandle {
  proc: ChildProcess;
  state: { stdout: string; stderr: string };
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  waitForStdout: (pattern: RegExp, timeoutMs: number) => Promise<boolean>;
}

// ----------------------------------------------------------------
// CLI arg parsing
// ----------------------------------------------------------------

function getScenarioArg(): number | null {
  const i = process.argv.indexOf('--scenario');
  if (i < 0 || i >= process.argv.length - 1) return null;
  const n = Number(process.argv[i + 1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ----------------------------------------------------------------
// Log parsing helpers
// ----------------------------------------------------------------

function parseLines(output: string): ParsedLog[] {
  const out: ParsedLog[] = [];
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') {
          out.push({ line, json: parsed as Record<string, unknown> });
          continue;
        }
      } catch {
        /* fall through */
      }
    }
    out.push({ line, json: null });
  }
  return out;
}

function countEvent(lines: ParsedLog[], event: string): number {
  let n = 0;
  for (const l of lines) if (l.json && l.json.event === event) n++;
  return n;
}

function findEvent(lines: ParsedLog[], event: string): Record<string, unknown> | null {
  for (const l of lines) if (l.json && l.json.event === event) return l.json;
  return null;
}

function eventIndex(lines: ParsedLog[], event: string): number {
  for (let i = 0; i < lines.length; i++) {
    const j = lines[i].json;
    if (j && j.event === event) return i;
  }
  return -1;
}

function strField(obj: Record<string, unknown> | null, key: string): string | undefined {
  if (!obj) return undefined;
  const v = obj[key];
  return typeof v === 'string' ? v : undefined;
}

function hasIllegalState(text: string): boolean {
  return text.includes('IllegalStateError');
}

function currentSecrets(): string[] {
  const list: string[] = [];
  for (const k of ['DATABASE_URL', 'DATABASE_URL_DISPATCHER', 'OPENAI_API_KEY']) {
    const v = process.env[k];
    if (v && v.length > 8) list.push(v);
  }
  return list;
}

function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length > 8) out = out.split(s).join('<redacted>');
  }
  return out;
}

function makeFatal(name: string): Error {
  const e = new Error('injected-failure');
  e.name = name;
  return e;
}

// ----------------------------------------------------------------
// Child process management
// ----------------------------------------------------------------

function spawnChild(command: string, args: string[], env: NodeJS.ProcessEnv): ChildHandle {
  const proc = spawn(command, args, {
    cwd: WORKER_CWD,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { stdout: '', stderr: '' };
  const waiters: Array<{ pattern: RegExp; resolve: (v: boolean) => void; timer: NodeJS.Timeout }> = [];

  proc.stdout?.on('data', (chunk: Buffer) => {
    state.stdout += chunk.toString('utf8');
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pattern.test(state.stdout)) {
        clearTimeout(waiters[i].timer);
        waiters[i].resolve(true);
        waiters.splice(i, 1);
      }
    }
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    state.stderr += chunk.toString('utf8');
  });

  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.once('exit', (code, signal) => {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve(false);
      }
      waiters.length = 0;
      resolve({ code, signal });
    });
  });

  const waitForStdout = (pattern: RegExp, timeoutMs: number): Promise<boolean> => {
    if (pattern.test(state.stdout)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve(false);
      }, timeoutMs);
      waiters.push({ pattern, resolve, timer });
    });
  };

  return { proc, state, exit, waitForStdout };
}

async function killChild(handle: ChildHandle): Promise<void> {
  if (handle.proc.exitCode !== null || handle.proc.signalCode !== null) return;
  try { handle.proc.kill('SIGKILL'); } catch { /* ignore */ }
  await Promise.race([handle.exit, new Promise<void>((r) => setTimeout(r, KILL_GRACE_MS))]);
}

async function waitForExit(
  handle: ChildHandle,
  timeoutMs: number
): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }> {
  let timer: NodeJS.Timeout | null = null;
  const timeoutP = new Promise<{ code: null; signal: null; timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ code: null, signal: null, timedOut: true }), timeoutMs);
  });
  const exitP = handle.exit.then(({ code, signal }) => ({ code, signal, timedOut: false as const }));
  const out = await Promise.race([exitP, timeoutP]);
  if (timer) clearTimeout(timer);
  return out;
}

// ----------------------------------------------------------------
// Parent scenario 1 — missing DATABASE_URL
// ----------------------------------------------------------------

async function parentScenario1(baseEnv: NodeJS.ProcessEnv): Promise<ScenarioResult> {
  const name = '1. missing DATABASE_URL';
  const env = { ...baseEnv };
  delete env.DATABASE_URL;
  const child = spawnChild('node', ['-r', 'ts-node/register/transpile-only', WORKER_ENTRY], env);
  const { code, timedOut } = await waitForExit(child, 20000);
  if (timedOut) { await killChild(child); return { name, pass: false, detail: 'did not exit within 20s' }; }
  const raw = child.state.stdout + '\n' + child.state.stderr;
  const redacted = redact(raw, currentSecrets());
  const hasName = redacted.includes('DATABASE_URL');
  const mentionsMissing = /Missing required environment variable/i.test(redacted);
  const leaked = !!(baseEnv.DATABASE_URL && raw.includes(baseEnv.DATABASE_URL));
  const pass = code !== 0 && hasName && mentionsMissing && !leaked;
  return { name, pass, detail: `exit=${code} hasName=${hasName} mentionsMissing=${mentionsMissing} leaked=${leaked}` };
}

// ----------------------------------------------------------------
// Parent scenario 2 — missing DATABASE_URL_DISPATCHER
// ----------------------------------------------------------------

async function parentScenario2(baseEnv: NodeJS.ProcessEnv): Promise<ScenarioResult> {
  const name = '2. missing DATABASE_URL_DISPATCHER';
  const env = { ...baseEnv };
  delete env.DATABASE_URL_DISPATCHER;
  const child = spawnChild('node', ['-r', 'ts-node/register/transpile-only', WORKER_ENTRY], env);
  const { code, timedOut } = await waitForExit(child, 20000);
  if (timedOut) { await killChild(child); return { name, pass: false, detail: 'did not exit within 20s' }; }
  const raw = child.state.stdout + '\n' + child.state.stderr;
  const redacted = redact(raw, currentSecrets());
  const hasName = redacted.includes('DATABASE_URL_DISPATCHER');
  const mentionsMissing = /Missing required environment variable/i.test(redacted);
  const leaked = !!(baseEnv.DATABASE_URL_DISPATCHER && raw.includes(baseEnv.DATABASE_URL_DISPATCHER));
  const pass = code !== 0 && hasName && mentionsMissing && !leaked;
  return { name, pass, detail: `exit=${code} hasName=${hasName} mentionsMissing=${mentionsMissing} leaked=${leaked}` };
}

// ----------------------------------------------------------------
// Parent scenarios 3,4,5 — graceful SIGTERM / SIGINT
// ----------------------------------------------------------------

async function parentGraceful(
  name: string,
  signal: 'SIGTERM' | 'SIGINT',
  baseEnv: NodeJS.ProcessEnv,
  requireSignalField: boolean
): Promise<ScenarioResult> {
  const child = spawnChild('node', ['-r', 'ts-node/register/transpile-only', WORKER_ENTRY], baseEnv);
  const ready = await child.waitForStdout(/Worker ready:/, READY_TIMEOUT_MS);
  if (!ready) { await killChild(child); return { name, pass: false, detail: 'Worker ready not observed' }; }
  child.proc.kill(signal);
  const { code, timedOut } = await waitForExit(child, SIGNAL_EXIT_TIMEOUT_MS);
  if (timedOut) { await killChild(child); return { name, pass: false, detail: 'did not exit within timeout' }; }
  const lines = parseLines(child.state.stdout + '\n' + child.state.stderr);
  const initCount = countEvent(lines, 'worker shutdown initiated');
  const settledCount = countEvent(lines, 'all components settled');
  const completeCount = countEvent(lines, 'worker shutdown complete');
  const fatalCount = countEvent(lines, 'fatal component failure');
  const termCount = countEvent(lines, 'worker terminated with fatal error');
  const initPayload = findEvent(lines, 'worker shutdown initiated');
  const signalField = strField(initPayload, 'signal');
  const illegal = hasIllegalState(child.state.stdout + child.state.stderr);
  const pass = code === 0
    && initCount === 1
    && settledCount === 1
    && completeCount === 1
    && fatalCount === 0
    && termCount === 0
    && (!requireSignalField || signalField === signal)
    && !illegal;
  return {
    name,
    pass,
    detail: `exit=${code} init=${initCount} settled=${settledCount} complete=${completeCount} fatal=${fatalCount} term=${termCount} signal=${signalField} illegal=${illegal}`,
  };
}

// ----------------------------------------------------------------
// Parent scenario 6 — deterministic double-signal race
// ----------------------------------------------------------------

async function parentScenario6(baseEnv: NodeJS.ProcessEnv): Promise<ScenarioResult> {
  const name = '6. deterministic double-signal race';
  const child = spawnChild(
    'node',
    ['-r', 'ts-node/register/transpile-only', TEST_SCRIPT, '--scenario', '6'],
    baseEnv
  );
  const { code, timedOut } = await waitForExit(child, SCENARIO_TIMEOUT_MS);
  if (timedOut) { await killChild(child); return { name, pass: false, detail: 'did not exit within timeout' }; }
  const lines = parseLines(child.state.stdout + '\n' + child.state.stderr);
  const initCount = countEvent(lines, 'worker shutdown initiated');
  const alreadyCount = countEvent(lines, 'shutdown already in progress');
  const settledCount = countEvent(lines, 'all components settled');
  const completeCount = countEvent(lines, 'worker shutdown complete');
  const fatalCount = countEvent(lines, 'fatal component failure');
  const illegal = hasIllegalState(child.state.stdout + child.state.stderr);
  const sig1 = child.state.stdout.includes('CHILD6_SIGTERM_1_DELIVERED');
  const sig2 = child.state.stdout.includes('CHILD6_SIGTERM_2_DELIVERED');
  const pass = code === 0
    && initCount === 1
    && alreadyCount === 1
    && settledCount === 1
    && completeCount === 1
    && fatalCount === 0
    && !illegal
    && sig1
    && sig2;
  return {
    name,
    pass,
    detail: `exit=${code} init=${initCount} already=${alreadyCount} settled=${settledCount} complete=${completeCount} fatal=${fatalCount} sig1=${sig1} sig2=${sig2} illegal=${illegal}`,
  };
}

// ----------------------------------------------------------------
// Parent scenario 7 — cleanup ordering
// ----------------------------------------------------------------

async function parentScenario7(baseEnv: NodeJS.ProcessEnv): Promise<ScenarioResult> {
  const name = '7. cleanup ordering';
  const child = spawnChild('node', ['-r', 'ts-node/register/transpile-only', WORKER_ENTRY], baseEnv);
  const ready = await child.waitForStdout(/Worker ready:/, READY_TIMEOUT_MS);
  if (!ready) { await killChild(child); return { name, pass: false, detail: 'ready not observed' }; }
  child.proc.kill('SIGTERM');
  const { code, timedOut } = await waitForExit(child, SIGNAL_EXIT_TIMEOUT_MS);
  if (timedOut) { await killChild(child); return { name, pass: false, detail: 'did not exit' }; }
  const lines = parseLines(child.state.stdout + '\n' + child.state.stderr);
  const dStop = eventIndex(lines, 'dispatcher stopped');
  const lStop = eventIndex(lines, 'lease recovery stopped');
  const cStop = eventIndex(lines, 'cancellation reconciler stopped');
  const dPool = eventIndex(lines, 'dispatcher pool closed');
  const aPool = eventIndex(lines, 'app pool closed');
  const complete = eventIndex(lines, 'worker shutdown complete');
  const lastStop = Math.max(dStop, lStop, cStop);
  const pass = code === 0
    && lastStop >= 0
    && dPool > lastStop
    && aPool > dPool
    && complete > aPool;
  return {
    name,
    pass,
    detail: `exit=${code} stops=[${dStop},${lStop},${cStop}] last=${lastStop} dPool=${dPool} aPool=${aPool} complete=${complete}`,
  };
}

// ----------------------------------------------------------------
// Parent spawner for child-mode scenarios (8-12)
// ----------------------------------------------------------------

async function parentLoggerPrecedence(baseEnv: NodeJS.ProcessEnv): Promise<ScenarioResult> {
  const name = '13. logger component precedence';
  const child = spawnChild(
    'node',
    ['-r', 'ts-node/register/transpile-only', TEST_SCRIPT, '--scenario', '99'],
    baseEnv
  );
  const { code, timedOut } = await waitForExit(child, SCENARIO_TIMEOUT_MS);
  if (timedOut) { await killChild(child); return { name, pass: false, detail: 'timed out' }; }
  const out = child.state.stdout;
  const c1 = out.includes('CHILD99_CASE1_OK');
  const c2 = out.includes('CHILD99_CASE2_OK');
  const c3 = out.includes('CHILD99_CASE3_OK');
  const pass = code === 0 && c1 && c2 && c3;
  return {
    name,
    pass,
    detail: `exit=${code} case1=${c1} case2=${c2} case3=${c3}`,
  };
}

async function runChildScenario(
  scenario: number,
  baseEnv: NodeJS.ProcessEnv
): Promise<{ code: number | null; timedOut: boolean; lines: ParsedLog[]; raw: string }> {
  const child = spawnChild(
    'node',
    ['-r', 'ts-node/register/transpile-only', TEST_SCRIPT, '--scenario', String(scenario)],
    baseEnv
  );
  const { code, timedOut } = await waitForExit(child, SCENARIO_TIMEOUT_MS);
  if (timedOut) await killChild(child);
  return {
    code,
    timedOut,
    lines: parseLines(child.state.stdout + '\n' + child.state.stderr),
    raw: child.state.stdout + '\n' + child.state.stderr,
  };
}

// ----------------------------------------------------------------
// Parent scenario 8 — fatal worker.run
// ----------------------------------------------------------------

async function parentScenario8(baseEnv: NodeJS.ProcessEnv): Promise<ScenarioResult> {
  const name = '8. fatal worker.run';
  const { code, timedOut, lines, raw } = await runChildScenario(8, baseEnv);
  if (timedOut) return { name, pass: false, detail: 'timed out' };
  const initCount = countEvent(lines, 'worker shutdown initiated');
  const fatalCount = countEvent(lines, 'fatal component failure');
  const fatalPayload = findEvent(lines, 'fatal component failure');
  const settledCount = countEvent(lines, 'all components settled');
  const termCount = countEvent(lines, 'worker terminated with fatal error');
  const termPayload = findEvent(lines, 'worker terminated with fatal error');
  const dPool = countEvent(lines, 'dispatcher pool closed');
  const aPool = countEvent(lines, 'app pool closed');
  const illegal = hasIllegalState(raw);
  const fatalClass = strField(fatalPayload, 'error_class');
  const termClass = strField(termPayload, 'error_class');
  const fatalComp = strField(fatalPayload, 'component');
  const termComp = strField(termPayload, 'component');
  const leaked = currentSecrets().some((s) => raw.includes(s));
  const pass = code === 1
    && initCount === 1
    && fatalCount === 1
    && fatalClass === 'WorkerRunFatal'
    && fatalComp === 'worker.run'
    && settledCount === 1
    && termCount === 1
    && termClass === 'WorkerRunFatal'
    && termComp === 'worker.run'
    && dPool === 1
    && aPool === 1
    && !illegal
    && !leaked;
  return {
    name,
    pass,
    detail: `exit=${code} init=${initCount} fatal=${fatalCount}/${fatalClass}/${fatalComp} settled=${settledCount} term=${termCount}/${termClass}/${termComp} dPool=${dPool} aPool=${aPool} illegal=${illegal} leaked=${leaked}`,
  };
}

// ----------------------------------------------------------------
// Parent scenarios 9-11 — fatal auxiliary components
// ----------------------------------------------------------------

async function parentFatalAux(
  name: string,
  scenario: number,
  expectedComponent: string,
  baseEnv: NodeJS.ProcessEnv
): Promise<ScenarioResult> {
  const { code, timedOut, lines, raw } = await runChildScenario(scenario, baseEnv);
  if (timedOut) return { name, pass: false, detail: 'timed out' };
  const initCount = countEvent(lines, 'worker shutdown initiated');
  const fatalCount = countEvent(lines, 'fatal component failure');
  const fatalPayload = findEvent(lines, 'fatal component failure');
  const settledCount = countEvent(lines, 'all components settled');
  const termCount = countEvent(lines, 'worker terminated with fatal error');
  const termPayload = findEvent(lines, 'worker terminated with fatal error');
  const illegal = hasIllegalState(raw);
  const fatalClass = strField(fatalPayload, 'error_class');
  const termClass = strField(termPayload, 'error_class');
  const fatalComp = strField(fatalPayload, 'component');
  const termComp = strField(termPayload, 'component');
  const expectedClass = expectedComponent.charAt(0).toUpperCase() + expectedComponent.slice(1) + 'Fatal';
  const pass = code === 1
    && initCount === 1
    && fatalCount === 1
    && fatalClass === expectedClass
    && fatalComp === expectedComponent
    && settledCount === 1
    && termCount === 1
    && termClass === expectedClass
    && termComp === expectedComponent
    && !illegal;
  return {
    name,
    pass,
    detail: `exit=${code} init=${initCount} fatal=${fatalCount}/${fatalClass}/${fatalComp} settled=${settledCount} term=${termCount}/${termClass}/${termComp} illegal=${illegal}`,
  };
}

// ----------------------------------------------------------------
// Parent scenario 12 — first-fatal-wins
// ----------------------------------------------------------------

async function parentScenario12(baseEnv: NodeJS.ProcessEnv): Promise<ScenarioResult> {
  const name = '12. first-fatal-wins';
  const { code, timedOut, lines, raw } = await runChildScenario(12, baseEnv);
  if (timedOut) return { name, pass: false, detail: 'timed out' };
  const fatalCount = countEvent(lines, 'fatal component failure');
  const fatalPayload = findEvent(lines, 'fatal component failure');
  const termPayload = findEvent(lines, 'worker terminated with fatal error');
  const illegal = hasIllegalState(raw);
  const fatalClass = strField(fatalPayload, 'error_class');
  const termClass = strField(termPayload, 'error_class');
  const fatalComp = strField(fatalPayload, 'component');
  const termComp = strField(termPayload, 'component');
  const pass = code === 1
    && fatalCount === 1
    && fatalClass === 'DispatcherFatal'
    && fatalComp === 'dispatcher'
    && termClass === 'DispatcherFatal'
    && termComp === 'dispatcher'
    && !illegal;
  return {
    name,
    pass,
    detail: `exit=${code} fatalCount=${fatalCount} fatalClass=${fatalClass}/${fatalComp} termClass=${termClass}/${termComp} illegal=${illegal}`,
  };
}

// ----------------------------------------------------------------
// Child mode — scenario 6 (deterministic double-signal race)
// ----------------------------------------------------------------

async function childScenario6(): Promise<number> {
  console.log('CHILD6_START');

  let release: () => void = () => {};
  const dispatcherPending = new Promise<void>((r) => { release = r; });

  let ready: () => void = () => {};
  const readyPromise = new Promise<void>((r) => { ready = r; });

  let sigtermCount = 0;
  process.on('SIGTERM', () => {
    sigtermCount++;
    if (sigtermCount === 1) {
      console.log('CHILD6_SIGTERM_1_DELIVERED');
      queueMicrotask(() => {
        process.kill(process.pid, 'SIGTERM');
      });
    } else if (sigtermCount === 2) {
      console.log('CHILD6_SIGTERM_2_DELIVERED');
      queueMicrotask(() => {
        release();
      });
    }
  });

  const workerMod = require(WORKER_ENTRY);
  const mainFn = workerMod.main as (overrides?: unknown) => Promise<void>;

  const overrides = {
    runDispatcher: (_signal: AbortSignal) => {
      ready();
      return dispatcherPending;
    },
  };

  const mainPromise = mainFn(overrides);

  await readyPromise;
  console.log('CHILD6_READY');

  process.kill(process.pid, 'SIGTERM');

  try {
    await mainPromise;
    console.log('CHILD6_SIGTERM_COUNT=' + sigtermCount);
    return 0;
  } catch {
    console.log('CHILD6_SIGTERM_COUNT=' + sigtermCount);
    return 1;
  }
}

// ----------------------------------------------------------------
// Child mode — scenario 8 (fatal worker.run override)
// ----------------------------------------------------------------

async function childScenario8(): Promise<number> {
  console.log('CHILD8_START');
  const workerMod = require(WORKER_ENTRY);
  const mainFn = workerMod.main as (overrides?: unknown) => Promise<void>;
  const overrides = {
    workerRun: () => Promise.reject(makeFatal('WorkerRunFatal')),
  };
  const mainPromise = mainFn(overrides);
  try {
    await mainPromise;
    console.log('CHILD8_UNEXPECTED_GRACEFUL');
    return 0;
  } catch {
    console.log('CHILD8_MAIN_REJECTED');
    return 1;
  }
}

// ----------------------------------------------------------------
// Child mode — scenarios 9-11 (fatal auxiliary components)
// ----------------------------------------------------------------

interface FatalAuxConfig {
  component: 'dispatcher' | 'leaseRecovery' | 'cancellationReconciler';
  overrideKey: 'runDispatcher' | 'runLeaseRecovery' | 'runCancellationReconciler';
}

const FATAL_AUX_CONFIG: Record<number, FatalAuxConfig> = {
  9: { component: 'dispatcher', overrideKey: 'runDispatcher' },
  10: { component: 'leaseRecovery', overrideKey: 'runLeaseRecovery' },
  11: { component: 'cancellationReconciler', overrideKey: 'runCancellationReconciler' },
};

/**
 * Child mode for scenarios 9-11 and 12.
 *
 * Waits for the Temporal worker to reach RUNNING (observed via the SDK's
 * stdout log line), then triggers the auxiliary component's rejection so
 * the fatal convergence path runs while the worker is genuinely RUNNING.
 *
 * When `secondFatal` is true (scenario 12), the specified secondary
 * component rejects on the next check-phase tick to test first-fatal-wins
 * without sleeps.
 */
async function childFatalAux(
  scenario: number,
  secondFatalComponent?: FatalAuxConfig
): Promise<number> {
  console.log('CHILD_AUX_START scenario=' + scenario);

  let primaryReject: (err: Error) => void = () => {};
  const primaryPromise = new Promise<never>((_, r) => { primaryReject = (err) => r(err); });

  let secondaryReject: ((err: Error) => void) | null = null;
  let secondaryPromise: Promise<never> | null = null;
  if (secondFatalComponent) {
    secondaryPromise = new Promise<never>((_, r) => { secondaryReject = (err) => r(err); });
  }

  // Deterministic readiness. The overridden component is invoked
  // synchronously by main() after phase has been set to 'RUNNING' and
  // before the remaining components are attached. Firing this signal
  // inside the override is an exact synchronization point — no stdout
  // scraping and no sleeps.
  let primaryReady: () => void = () => {};
  const primaryReadyP = new Promise<void>((r) => { primaryReady = r; });

  const overrides: Record<string, unknown> = {};
  if (scenario === 12) {
    // Scenario 12: dispatcher is primary, leaseRecovery is secondary
    overrides.runDispatcher = () => { primaryReady(); return primaryPromise; };
    overrides.runLeaseRecovery = () => secondaryPromise;
  } else {
    const cfg = FATAL_AUX_CONFIG[scenario];
    overrides[cfg.overrideKey] = () => { primaryReady(); return primaryPromise; };
  }

  const workerMod = require(WORKER_ENTRY);
  const mainFn = workerMod.main as (o?: unknown) => Promise<void>;
  const mainPromise = mainFn(overrides);

  await primaryReadyP;
  console.log('CHILD_AUX_PRIMARY_CALLED scenario=' + scenario);

  // Reject on the next microtask. By the time this fires, main() has
  // synchronously attached all four components and is awaiting
  // Promise.allSettled; the attachFatal wrapper observes the rejection
  // while phase === 'RUNNING' and initiates shutdown.
  const primaryFatalName = scenario === 12
    ? 'DispatcherFatal'
    : FATAL_AUX_CONFIG[scenario].component.charAt(0).toUpperCase() +
      FATAL_AUX_CONFIG[scenario].component.slice(1) +
      'Fatal';

  queueMicrotask(() => {
    primaryReject(makeFatal(primaryFatalName));
    if (secondFatalComponent && secondaryReject) {
      setImmediate(() => {
        if (secondaryReject) secondaryReject(makeFatal('LeaseRecoveryFatal'));
      });
    }
  });

  try {
    await mainPromise;
    console.log('CHILD_AUX_UNEXPECTED_GRACEFUL scenario=' + scenario);
    return 0;
  } catch {
    console.log('CHILD_AUX_MAIN_REJECTED scenario=' + scenario);
    return 1;
  }
}

// ----------------------------------------------------------------
// Child mode dispatcher
// ----------------------------------------------------------------

async function childLoggerPrecedence(): Promise<number> {
  // Focused logger precedence verification (Part F).
  // Runs in isolation so it does not pollute the parent's stdout.

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createLogger } = require('@agentic/observability') as {
    createLogger: (ctx: { service: 'web' | 'worker'; component: string }) => {
      info: (event: string, meta?: Record<string, unknown>) => void;
      warn: (event: string, meta?: Record<string, unknown>) => void;
      error: (event: string, meta?: Record<string, unknown>) => void;
    };
  };

  const captured: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (chunk: unknown) => {
    captured.push(String(chunk));
    return true;
  };
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (chunk: unknown) => {
    captured.push(String(chunk));
    return true;
  };

  let case1 = false;
  let case2 = false;
  let case3 = false;

  try {
    // CASE 1: context.component = 'lifecycle', meta.component = 'dispatcher'
    // Expected final JSON: component = 'dispatcher'
    const log1 = createLogger({ service: 'worker', component: 'lifecycle' });
    captured.length = 0;
    log1.error('probe1', { component: 'dispatcher', error_class: 'X' });
    const j1 = findEvent(parseLines(captured.join('')), 'probe1');
    case1 = !!(j1 && j1.component === 'dispatcher');

    // CASE 2: context.component = 'dispatcher', no meta.component
    // Expected final JSON: component = 'dispatcher'
    const log2 = createLogger({ service: 'worker', component: 'dispatcher' });
    captured.length = 0;
    log2.info('probe2');
    const j2 = findEvent(parseLines(captured.join('')), 'probe2');
    case2 = !!(j2 && j2.component === 'dispatcher');

    // CASE 3: context.component = 'lifecycle', meta has task_id but no component
    // Expected final JSON: component = 'lifecycle', task_id = 'x'
    const log3 = createLogger({ service: 'worker', component: 'lifecycle' });
    captured.length = 0;
    log3.info('probe3', { task_id: 'x' });
    const j3 = findEvent(parseLines(captured.join('')), 'probe3');
    case3 = !!(j3 && j3.component === 'lifecycle' && j3.task_id === 'x');
  } finally {
    (process.stdout as unknown as { write: typeof process.stdout.write }).write = origOut;
    (process.stderr as unknown as { write: typeof process.stderr.write }).write = origErr;
  }

  console.log(case1 ? 'CHILD99_CASE1_OK' : 'CHILD99_CASE1_FAIL');
  console.log(case2 ? 'CHILD99_CASE2_OK' : 'CHILD99_CASE2_FAIL');
  console.log(case3 ? 'CHILD99_CASE3_OK' : 'CHILD99_CASE3_FAIL');

  return (case1 && case2 && case3) ? 0 : 1;
}

async function runChildMode(scenario: number): Promise<number> {
  try {
    if (scenario === 6) return await childScenario6();
    if (scenario === 8) return await childScenario8();
    if (scenario === 99) return await childLoggerPrecedence();
    if (scenario === 9 || scenario === 10 || scenario === 11) {
      return await childFatalAux(scenario);
    }
    if (scenario === 12) {
      const secondary: FatalAuxConfig = {
        component: 'leaseRecovery',
        overrideKey: 'runLeaseRecovery',
      };
      return await childFatalAux(12, secondary);
    }
    console.error('[P319-LC] Unknown child scenario: ' + scenario);
    return 2;
  } catch (err) {
    console.error('[P319-LC] Child scenario error:', err instanceof Error ? err.message : String(err));
    return 2;
  }
}

// ----------------------------------------------------------------
// Parent mode dispatcher
// ----------------------------------------------------------------

async function runParentMode(): Promise<number> {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  const results: ScenarioResult[] = [];

  const push = (r: ScenarioResult): void => {
    results.push(r);
    console.log('  [' + (r.pass ? 'PASS' : 'FAIL') + '] ' + r.name + ': ' + r.detail);
  };

  console.log('[P319-LC] test-p319-worker-lifecycle starting');

  push(await parentScenario1(baseEnv));
  push(await parentScenario2(baseEnv));
  push(await parentGraceful('3. normal boot', 'SIGTERM', baseEnv, false));
  push(await parentGraceful('4. graceful SIGTERM', 'SIGTERM', baseEnv, true));
  push(await parentGraceful('5. graceful SIGINT', 'SIGINT', baseEnv, true));
  push(await parentScenario6(baseEnv));
  push(await parentScenario7(baseEnv));
  push(await parentScenario8(baseEnv));
  push(await parentFatalAux('9. fatal dispatcher', 9, 'dispatcher', baseEnv));
  push(await parentFatalAux('10. fatal leaseRecovery', 10, 'leaseRecovery', baseEnv));
  push(await parentFatalAux('11. fatal cancellationReconciler', 11, 'cancellationReconciler', baseEnv));
  push(await parentScenario12(baseEnv));
  push(await parentLoggerPrecedence(baseEnv));

  const passed = results.filter((r) => r.pass).length;
  console.log('');
  console.log('[P319-LC] ' + passed + '/' + results.length + ' scenarios passed');
  for (const r of results) {
    if (!r.pass) console.log('  FAILED: ' + r.name + ' :: ' + r.detail);
  }
  return passed === results.length ? 0 : 1;
}

// ----------------------------------------------------------------
// Main
// ----------------------------------------------------------------

async function main(): Promise<void> {
  const scenario = getScenarioArg();
  if (scenario !== null) {
    const code = await runChildMode(scenario);
    process.exit(code);
  }
  const code = await runParentMode();
  process.exit(code);
}

main().catch((err) => {
  console.error('[P319-LC] FATAL:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
