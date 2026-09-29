/**
 * Phase 3.23 — offline tests for worker startup configuration validation.
 *
 * Tests validateWorkerStartupEnv() in isolation. No network, no DB, no
 * Temporal, no process.env mutation. All environment objects are injected.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-env-validation.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { validateWorkerStartupEnv } from '../env';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

type Env = NodeJS.ProcessEnv;

const CORE: Env = {
  DATABASE_URL: 'postgres://localhost/app',
  DATABASE_URL_DISPATCHER: 'postgres://localhost/app',
};

function expectPass(name: string, env: Env): void {
  try {
    validateWorkerStartupEnv(env);
    record(name, true, 'no throw');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    record(name, false, 'unexpected throw: ' + msg.slice(0, 120));
  }
}

function expectFail(
  name: string,
  env: Env,
  contains: string[],
  notContains: string[] = []
): void {
  try {
    validateWorkerStartupEnv(env);
    record(name, false, 'expected throw, got success');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const missingContains = contains.filter((s) => !msg.includes(s));
    const hasForbidden = notContains.filter((s) => msg.includes(s));
    const ok = missingContains.length === 0 && hasForbidden.length === 0;
    record(
      name,
      ok,
      'msg="' + msg.replace(/\n/g, ' | ').slice(0, 120) + '"'
    );
  }
}

async function main(): Promise<void> {
  console.log('[ENV] Worker startup validation tests');

  expectPass('1. valid core environment', { ...CORE, SEARXNG_URL: 'http://localhost:8081' });
  expectFail('2. missing DATABASE_URL', { DATABASE_URL_DISPATCHER: 'x' }, [
    'DATABASE_URL',
  ]);
  expectFail('3. missing DATABASE_URL_DISPATCHER', { DATABASE_URL: 'x' }, [
    'DATABASE_URL_DISPATCHER',
  ]);

  expectPass('4. omitted SEARCH_PROVIDER defaults to searxng with URL', {
    ...CORE,
    SEARXNG_URL: 'http://localhost:8081',
  });
  expectPass('5. explicit SEARCH_PROVIDER=searxng with URL', {
    ...CORE,
    SEARCH_PROVIDER: 'searxng',
    SEARXNG_URL: 'http://localhost:8081',
  });
  expectFail(
    '6. SEARCH_PROVIDER=searxng without SEARXNG_URL',
    { ...CORE, SEARCH_PROVIDER: 'searxng' },
    ['SEARXNG_URL']
  );

  expectPass('7. SEARCH_PROVIDER=brave with BRAVE_SEARCH_API_KEY', {
    ...CORE,
    SEARCH_PROVIDER: 'brave',
    BRAVE_SEARCH_API_KEY: 'test-key',
  });
  expectFail(
    '8. SEARCH_PROVIDER=brave without BRAVE_SEARCH_API_KEY',
    { ...CORE, SEARCH_PROVIDER: 'brave' },
    ['BRAVE_SEARCH_API_KEY']
  );
  expectFail(
    '9. unsupported SEARCH_PROVIDER fails early',
    { ...CORE, SEARCH_PROVIDER: 'openserp', SEARXNG_URL: 'http://x' },
    ['Unsupported SEARCH_PROVIDER', 'openserp']
  );
  expectPass('10. SEARCH_PROVIDER=brave is case-insensitive', {
    ...CORE,
    SEARCH_PROVIDER: 'BRAVE',
    BRAVE_SEARCH_API_KEY: 'test-key',
  });

  expectFail(
    '11. empty SEARCH_PROVIDER defaults to searxng (requires SEARXNG_URL)',
    { ...CORE, SEARCH_PROVIDER: '' },
    ['SEARXNG_URL']
  );
  expectPass(
    '12. active brave does not require inactive searxng creds',
    {
      ...CORE,
      SEARCH_PROVIDER: 'brave',
      BRAVE_SEARCH_API_KEY: 'test-key',
    }
  );

  expectPass('13. omitted LLM_PROVIDER defaults to ollama', {
    ...CORE,
    SEARXNG_URL: 'http://localhost:8081',
  });
  expectPass('14. LLM_PROVIDER=ollama (no credentials required)', {
    ...CORE,
    SEARXNG_URL: 'http://localhost:8081',
    LLM_PROVIDER: 'ollama',
  });
  expectPass('15. LLM_PROVIDER=openai with OPENAI_API_KEY', {
    ...CORE,
    SEARXNG_URL: 'http://localhost:8081',
    LLM_PROVIDER: 'openai',
    OPENAI_API_KEY: 'test-llm-key',
  });
  expectFail(
    '16. LLM_PROVIDER=openai without OPENAI_API_KEY',
    { ...CORE, SEARXNG_URL: 'http://localhost:8081', LLM_PROVIDER: 'openai' },
    ['OPENAI_API_KEY']
  );
  expectFail(
    '17. unsupported LLM_PROVIDER fails early',
    {
      ...CORE,
      SEARXNG_URL: 'http://localhost:8081',
      LLM_PROVIDER: 'anthropic',
    },
    ['Unsupported LLM_PROVIDER', 'anthropic']
  );

  {
    const secretBraveValue = 'super-secret-brave-key-9999';
    expectFail(
      '18. present brave key never appears in unrelated error',
      {
        ...CORE,
        SEARCH_PROVIDER: 'brave',
        BRAVE_SEARCH_API_KEY: secretBraveValue,
        LLM_PROVIDER: 'openai',
      },
      ['OPENAI_API_KEY'],
      [secretBraveValue]
    );
  }

  {
    const secretBraveValue = 'another-secret-brave-key-4444';
    expectFail(
      '19. core-level error hides present provider secrets',
      {
        DATABASE_URL_DISPATCHER: 'x',
        SEARCH_PROVIDER: 'brave',
        BRAVE_SEARCH_API_KEY: secretBraveValue,
      },
      ['DATABASE_URL'],
      [secretBraveValue]
    );
  }

  {
    const env: Env = {
      ...CORE,
      SEARCH_PROVIDER: 'brave',
      BRAVE_SEARCH_API_KEY: 'k',
    };
    let firstOk = false;
    let secondOk = false;
    try {
      validateWorkerStartupEnv(env);
      firstOk = true;
    } catch {
      firstOk = false;
    }
    try {
      validateWorkerStartupEnv(env);
      secondOk = true;
    } catch {
      secondOk = false;
    }
    const ok = firstOk === secondOk && firstOk === true;
    record(
      '20. repeated validation is deterministic (identical outcome)',
      ok,
      'first=' + firstOk + ' second=' + secondOk
    );
  }

  console.log('');
  console.log('[ENV] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log('[ENV] ' + passed + '/' + results.length + ' passed');

  if (!all) {
    console.log('[ENV] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[ENV] All tests passed');
}

main().catch((err) => {
  console.error('[ENV] FATAL', err);
  process.exit(1);
});
