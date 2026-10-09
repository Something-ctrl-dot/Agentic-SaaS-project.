/**
 * V2-H.4.6 — focused tests for the recovery gate.
 *
 * Pure parse/predicate tests + behavioral tests that call the actual
 * runDispatcher / runLeaseRecovery / runCancellationReconciler under
 * paused mode with an already-aborted signal, proving the guard returns
 * without side effects. No DB. No Temporal.
 */

import {
  parseRecoveryMode,
  isRecoveryPaused,
  DEFAULT_RECOVERY_MODE,
} from '../recovery/mode';

interface Result { name: string; pass: boolean; detail: string; }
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
  try { return fn(); }
  finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function main(): Promise<void> {
  // ------- parseRecoveryMode -------
  record(
    'parseRecoveryMode: undefined → normal (default)',
    parseRecoveryMode(undefined) === 'normal' && DEFAULT_RECOVERY_MODE === 'normal',
    'default'
  );
  record(
    'parseRecoveryMode: empty string → normal',
    parseRecoveryMode('') === 'normal',
    'empty'
  );
  record(
    'parseRecoveryMode: "paused" → paused',
    parseRecoveryMode('paused') === 'paused',
    'ok'
  );
  record(
    'parseRecoveryMode: "PAUSED" → paused (case-insensitive)',
    parseRecoveryMode('PAUSED') === 'paused',
    'case'
  );
  record(
    'parseRecoveryMode: "  paused  " → paused (trimmed)',
    parseRecoveryMode('  paused  ') === 'paused',
    'trim'
  );
  {
    let threw = false;
    try { parseRecoveryMode('bogus'); } catch { threw = true; }
    record('parseRecoveryMode: "bogus" throws', threw, threw ? 'threw' : 'no throw');
  }

  // ------- isRecoveryPaused -------
  withEnv({ TASK_RECOVERY_MODE: undefined }, () => {
    record('isRecoveryPaused: env unset → false', isRecoveryPaused() === false, 'false');
  });
  withEnv({ TASK_RECOVERY_MODE: 'normal' }, () => {
    record('isRecoveryPaused: normal → false', isRecoveryPaused() === false, 'false');
  });
  withEnv({ TASK_RECOVERY_MODE: 'paused' }, () => {
    record('isRecoveryPaused: paused → true', isRecoveryPaused() === true, 'true');
  });

  // ------- runDispatcher / runLeaseRecovery / runCancellationReconciler
  //         with already-aborted signal in paused mode -------

  withEnv({ TASK_RECOVERY_MODE: 'paused' }, async () => {
    const { runDispatcher } = await import('../dispatcher');
    const { runLeaseRecovery } = await import('../dispatcher/leaseRecovery');
    const { runCancellationReconciler } = await import('../dispatcher/cancellationReconciler');

    const ac = new AbortController();
    ac.abort();

    // runDispatcher
    {
      const t0 = Date.now();
      let threw = false;
      try { await runDispatcher(ac.signal); } catch { threw = true; }
      const ms = Date.now() - t0;
      record(
        'runDispatcher: paused + aborted signal returns without throwing',
        !threw && ms < 2000,
        'threw=' + threw + ' ms=' + ms
      );
    }

    // runLeaseRecovery
    {
      const t0 = Date.now();
      let threw = false;
      try { await runLeaseRecovery(ac.signal); } catch { threw = true; }
      const ms = Date.now() - t0;
      record(
        'runLeaseRecovery: paused + aborted signal returns without throwing',
        !threw && ms < 2000,
        'threw=' + threw + ' ms=' + ms
      );
    }

    // runCancellationReconciler
    {
      const t0 = Date.now();
      let threw = false;
      try { await runCancellationReconciler(ac.signal); } catch { threw = true; }
      const ms = Date.now() - t0;
      record(
        'runCancellationReconciler: paused + aborted signal returns without throwing',
        !threw && ms < 2000,
        'threw=' + threw + ' ms=' + ms
      );
    }
  });

  // ------- main() paused short-circuit -------

  // Set env needed by validateWorkerStartupEnv (dummy values, never used).
  const envBackup: Record<string, string | undefined> = {
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_URL_DISPATCHER: process.env.DATABASE_URL_DISPATCHER,
    SEARXNG_URL: process.env.SEARXNG_URL,
    TASK_RECOVERY_MODE: process.env.TASK_RECOVERY_MODE,
  };
  process.env.DATABASE_URL = 'postgres://placeholder:placeholder@localhost:5432/placeholder';
  process.env.DATABASE_URL_DISPATCHER = 'postgres://placeholder:placeholder@localhost:5432/placeholder';
  process.env.SEARXNG_URL = 'http://placeholder.invalid/';
  process.env.TASK_RECOVERY_MODE = 'paused';

  {
    const calls = { worker: 0, dispatcher: 0, lease: 0, cancel: 0 };
    const { main } = await import('../worker');
    const p = main({
      workerRun: async () => { calls.worker++; },
      runDispatcher: async () => { calls.dispatcher++; },
      runLeaseRecovery: async () => { calls.lease++; },
      runCancellationReconciler: async () => { calls.cancel++; },
    });

    // Let main() reach the paused await.
    await new Promise((r) => setTimeout(r, 50));
    // Fire the once-handler inside the paused branch.
    process.emit('SIGINT');

    let threw = false;
    try { await p; } catch { threw = true; }
    record(
      'main(): paused short-circuit — no component started, resolves on SIGINT',
      !threw &&
        calls.worker === 0 &&
        calls.dispatcher === 0 &&
        calls.lease === 0 &&
        calls.cancel === 0,
      JSON.stringify(calls)
    );
  }

  // Restore env
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  // ------- summary -------
  let pass = 0;
  let allPass = true;
  console.log('');
  console.log('[RECOVERY-GATE-TEST] Results:');
  for (const r of results) {
    console.log(
      '  [' + (r.pass ? 'PASS' : 'FAIL') + '] ' + r.name + (r.detail ? ': ' + r.detail : '')
    );
    if (r.pass) pass++;
    else allPass = false;
  }
  console.log('');
  console.log('[RECOVERY-GATE-TEST] ' + pass + '/' + results.length + ' passed');
  if (!allPass) {
    console.log('[RECOVERY-GATE-TEST] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[RECOVERY-GATE-TEST] All recovery-gate tests passed');
}

main().catch((err) => {
  console.error('[RECOVERY-GATE-TEST] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
