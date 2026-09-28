/**
 * SEARCH-1 — offline tests for the search provider selector.
 *
 * Tests selectSearchProvider() in isolation. No network, no container,
 * no LLM, no Temporal, no database. Constructs only the selector and
 * inspects its behavior.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-search-provider.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { selectSearchProvider } from '../ai/search';
import type { SearchProviderEnv } from '../ai/search';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function expectThrow(
  name: string,
  fn: () => unknown,
  expectedTypeIncludes: string
): void {
  try {
    fn();
    record(name, false, 'expected throw, got success');
  } catch (err: any) {
    const type = err?.type ?? '';
    const message = err?.message ?? String(err);
    const pass =
      typeof type === 'string' && type.includes(expectedTypeIncludes);
    record(name, pass, `type=${type} msg="${String(message).slice(0, 80)}"`);
  }
}

async function main(): Promise<void> {
  console.log('[SEARCH-1] Provider selector tests');

  {
    const env: SearchProviderEnv = { SEARXNG_URL: 'http://localhost:8081' };
    const p = selectSearchProvider(env);
    const ok = !!p && typeof p.search === 'function';
    record('1. default selects searxng', ok, `typeof search=${typeof p?.search}`);
  }

  {
    const env: SearchProviderEnv = {
      SEARCH_PROVIDER: 'searxng',
      SEARXNG_URL: 'http://localhost:8081',
    };
    const p = selectSearchProvider(env);
    const ok = !!p && typeof p.search === 'function';
    record('2. explicit searxng selects searxng', ok, `typeof search=${typeof p?.search}`);
  }

  {
    const env: SearchProviderEnv = {
      SEARCH_PROVIDER: '',
      SEARXNG_URL: 'http://localhost:8081',
    };
    const p = selectSearchProvider(env);
    const ok = !!p && typeof p.search === 'function';
    record('3. empty SEARCH_PROVIDER defaults to searxng', ok, `typeof search=${typeof p?.search}`);
  }

  {
    const env: SearchProviderEnv = {
      SEARCH_PROVIDER: 'SEARXNG',
      SEARXNG_URL: 'http://localhost:8081',
    };
    const p = selectSearchProvider(env);
    const ok = !!p && typeof p.search === 'function';
    record('4. case-insensitive SEARXNG matches searxng', ok, `typeof search=${typeof p?.search}`);
  }

  {
    const env: SearchProviderEnv = {
      SEARCH_PROVIDER: 'searxng',
      SEARXNG_URL: 'http://localhost:8081',
      SEARXNG_TIMEOUT_MS: '5000',
    };
    const p = selectSearchProvider(env);
    const ok = !!p && typeof p.search === 'function';
    record('5. SEARXNG_TIMEOUT_MS accepted', ok, `typeof search=${typeof p?.search}`);
  }

  expectThrow(
    '6. searxng without URL throws ToolError.CONFIG',
    () => selectSearchProvider({ SEARCH_PROVIDER: 'searxng' }),
    'ToolError.CONFIG'
  );

  expectThrow(
    '7. unknown provider throws SEARCH_CONFIG_INVALID',
    () =>
      selectSearchProvider({
        SEARCH_PROVIDER: 'brave',
        SEARXNG_URL: 'http://localhost:8081',
      }),
    'SEARCH_CONFIG_INVALID'
  );

  console.log('');
  console.log('[SEARCH-1] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log(`[SEARCH-1] ${passed}/${results.length} passed`);

  if (!all) {
    console.log('[SEARCH-1] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[SEARCH-1] All tests passed');
}

main().catch((err) => {
  console.error('[SEARCH-1] FATAL', err);
  process.exit(1);
});
