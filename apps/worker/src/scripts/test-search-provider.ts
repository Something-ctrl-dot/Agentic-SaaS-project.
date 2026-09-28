/**
 * SEARCH-1 / SEARCH-2 — offline tests for the search provider selector
 * and the Brave adapter.
 *
 * Tests are offline and deterministic. No network, no container, no LLM,
 * no Temporal, no database. The Brave adapter is exercised via an
 * injected fetchImpl so its normalization, error mapping, and envelope
 * validation can be verified without a real API key.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-search-provider.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { selectSearchProvider } from '../ai/search';
import type { SearchProviderEnv } from '../ai/search';
import { BraveSearchProvider } from '@agentic/ai';
import { ToolError } from '@agentic/ai';
import type { WebSearchInput } from '@agentic/ai';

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

async function expectToolError(
  name: string,
  fn: () => Promise<unknown>,
  expectedCode: string
): Promise<void> {
  try {
    await fn();
    record(name, false, 'expected ToolError, got success');
  } catch (err: any) {
    const isToolError = err instanceof ToolError;
    const code = isToolError ? err.code : '';
    const pass = isToolError && code === expectedCode;
    record(name, pass, `code=${code} msg="${String(err?.message).slice(0, 80)}"`);
  }
}

// ---------------------------------------------------------------------------
// Fake fetch helpers (offline; no real network)
// ---------------------------------------------------------------------------

function okJson(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response;
}

function errorStatus(status: number): Response {
  return {
    ok: false,
    status,
    json: async () => ({}),
  } as unknown as Response;
}

function badJsonResponse(): Response {
  return {
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  } as unknown as Response;
}

function bravePayload(
  items: Array<{ url?: string; title?: string; description?: string }>
): unknown {
  return {
    web: {
      results: items.map((i) => ({
        url: i.url ?? '',
        title: i.title ?? '',
        description: i.description ?? '',
      })),
    },
  };
}

const TEST_KEY = 'test-brave-key-not-real';
const DUMMY_CTX = { organizationId: 'org-1', taskId: 'task-1' };

async function main(): Promise<void> {
  console.log('[SEARCH] Provider selector + Brave adapter tests');

  // -------------------------------------------------------------------------
  // SEARCH-1 selector tests (preserved verbatim)
  // -------------------------------------------------------------------------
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
    '7. brave without API key throws SEARCH_CONFIG_INVALID',
    () =>
      selectSearchProvider({
        SEARCH_PROVIDER: 'brave',
        SEARXNG_URL: 'http://localhost:8081',
      }),
    'SEARCH_CONFIG_INVALID'
  );

  // -------------------------------------------------------------------------
  // SEARCH-2 selector tests
  // -------------------------------------------------------------------------
  {
    const env: SearchProviderEnv = {
      SEARCH_PROVIDER: 'brave',
      BRAVE_SEARCH_API_KEY: TEST_KEY,
    };
    const p = selectSearchProvider(env);
    const ok = !!p && typeof p.search === 'function';
    record('8. brave provider selection', ok, `typeof search=${typeof p?.search}`);
  }

  {
    const env: SearchProviderEnv = {
      SEARCH_PROVIDER: 'BRAVE',
      BRAVE_SEARCH_API_KEY: TEST_KEY,
    };
    const p = selectSearchProvider(env);
    const ok = !!p && typeof p.search === 'function';
    record('9. case-insensitive BRAVE matches brave', ok, `typeof search=${typeof p?.search}`);
  }

  expectThrow(
    '10. brave without API key throws SEARCH_CONFIG_INVALID (missing-key branch)',
    () => selectSearchProvider({ SEARCH_PROVIDER: 'brave' }),
    'SEARCH_CONFIG_INVALID'
  );

  expectThrow(
    '11. unknown provider throws SEARCH_CONFIG_INVALID (duckduckgo)',
    () =>
      selectSearchProvider({
        SEARCH_PROVIDER: 'duckduckgo',
      }),
    'SEARCH_CONFIG_INVALID'
  );

  // -------------------------------------------------------------------------
  // SEARCH-2 Brave adapter tests (offline via injected fetchImpl)
  // -------------------------------------------------------------------------

  // Test 12: successful normalization — url/title/snippet/rank/provider mapping.
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson(
          bravePayload([
            { url: 'https://a.example.com/1', title: 'A', description: 'desc A' },
            { url: 'https://b.example.com/2', title: 'B', description: 'desc B' },
            { url: 'https://c.example.com/3', title: 'C', description: 'desc C' },
          ])
        )) as unknown as typeof fetch,
    });
    const out = await provider.search({ query: 'x' }, DUMMY_CTX);
    const ok =
      out.results.length === 3 &&
      out.results[0].url === 'https://a.example.com/1' &&
      out.results[0].title === 'A' &&
      out.results[0].snippet === 'desc A' &&
      out.results[0].rank === 1 &&
      out.results[0].provider === 'brave' &&
      typeof out.results[0].retrievedAt === 'string' &&
      out.results[1].rank === 2 &&
      out.results[2].rank === 3;
    record(
      '12. successful normalization (url/title/snippet/rank/provider)',
      ok,
      `len=${out.results.length} first=${out.results[0]?.url} provider=${out.results[0]?.provider}`
    );
  }

  // Test 13a: non-http(s) scheme (ftp) → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson(bravePayload([{ url: 'ftp://example.com/file', title: 'ftp' }]))) as unknown as typeof fetch,
    });
    await expectToolError(
      '13a. ftp URL → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 13b: javascript: scheme → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson(bravePayload([{ url: 'javascript:alert(1)', title: 'js' }]))) as unknown as typeof fetch,
    });
    await expectToolError(
      '13b. javascript: URL → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 13c: unparseable URL string → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson(bravePayload([{ url: 'not-a-url', title: 'bad' }]))) as unknown as typeof fetch,
    });
    await expectToolError(
      '13c. unparseable URL → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 13d: https:// with no host → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson(bravePayload([{ url: 'https://', title: 'empty-host' }]))) as unknown as typeof fetch,
    });
    await expectToolError(
      '13d. https:// with empty host → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 14: deduplication — canonical equivalent URLs collapse.
  // All items have valid HTTP(S) URLs; deduplication is preserved.
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson(
          bravePayload([
            { url: 'https://dup.example.com/a', title: 'first' },
            { url: 'https://dup.example.com/a/', title: 'trailing-slash' },
            { url: 'https://DUP.example.com/a', title: 'uppercase-host' },
            { url: 'https://dup.example.com/b', title: 'distinct' },
          ])
        )) as unknown as typeof fetch,
    });
    const out = await provider.search({ query: 'x' }, DUMMY_CTX);
    const ok = out.results.length === 2;
    record(
      '14. deduplication canonicalizes duplicates',
      ok,
      `len=${out.results.length}`
    );
  }

  // Test 15: valid empty response → { results: [] }
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson({ web: { results: [] } })) as unknown as typeof fetch,
    });
    const out = await provider.search({ query: 'x' }, DUMMY_CTX);
    const ok = Array.isArray(out.results) && out.results.length === 0;
    record('15. valid empty response returns { results: [] }', ok, `len=${out.results.length}`);
  }

  // Test 16: malformed JSON → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () => badJsonResponse()) as unknown as typeof fetch,
    });
    await expectToolError(
      '16. malformed JSON → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 17: missing "web" envelope → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () => okJson({})) as unknown as typeof fetch,
    });
    await expectToolError(
      '17. missing "web" → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 18: web present but results not an array → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson({ web: { results: 'not-an-array' } })) as unknown as typeof fetch,
    });
    await expectToolError(
      '18. web.results not array → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 19: result item missing required url → EXECUTION_FAILED
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () =>
        okJson({ web: { results: [{ title: 'no-url' }] } })) as unknown as typeof fetch,
    });
    await expectToolError(
      '19. result item missing url → EXECUTION_FAILED',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'EXECUTION_FAILED'
    );
  }

  // Test 20: timeout / AbortError → TIMEOUT
  {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () => {
        throw abortErr;
      }) as unknown as typeof fetch,
    });
    await expectToolError(
      '20. AbortError → TIMEOUT',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'TIMEOUT'
    );
  }

  // Test 21: network failure → UNAVAILABLE
  {
    const provider = new BraveSearchProvider({
      apiKey: TEST_KEY,
      fetchImpl: (async () => {
        throw new Error('socket hang up');
      }) as unknown as typeof fetch,
    });
    await expectToolError(
      '21. network failure → UNAVAILABLE',
      () => provider.search({ query: 'x' }, DUMMY_CTX),
      'UNAVAILABLE'
    );
  }

  // Test 22: 4xx mapping (401, 403, 422, 418) → INVALID_INPUT
  {
    const codes = [401, 403, 422, 418];
    for (const status of codes) {
      const provider = new BraveSearchProvider({
        apiKey: TEST_KEY,
        fetchImpl: (async () => errorStatus(status)) as unknown as typeof fetch,
      });
      await expectToolError(
        `22. HTTP ${status} → INVALID_INPUT`,
        () => provider.search({ query: 'x' }, DUMMY_CTX),
        'INVALID_INPUT'
      );
    }
  }

  // Test 23: 429 and 5xx → UNAVAILABLE
  {
    const codes = [429, 500, 502, 503];
    for (const status of codes) {
      const provider = new BraveSearchProvider({
        apiKey: TEST_KEY,
        fetchImpl: (async () => errorStatus(status)) as unknown as typeof fetch,
      });
      await expectToolError(
        `23. HTTP ${status} → UNAVAILABLE`,
        () => provider.search({ query: 'x' }, DUMMY_CTX),
        'UNAVAILABLE'
      );
    }
  }

  // Test 24: API key never appears in error text
  {
    const provider = new BraveSearchProvider({
      apiKey: 'super-secret-key-12345',
      fetchImpl: (async () => errorStatus(401)) as unknown as typeof fetch,
    });
    try {
      await provider.search({ query: 'x' }, DUMMY_CTX);
      record('24. API key not in error text', false, 'expected throw');
    } catch (err: any) {
      const msg = String(err?.message ?? '') + ' ' + String(err?.type ?? '');
      const leaked = msg.includes('super-secret-key-12345');
      record(
        '24. API key not in error text',
        !leaked,
        `leaked=${leaked} msg="${msg.slice(0, 80)}"`
      );
    }
  }

  // -------------------------------------------------------------------------
  // Report
  // -------------------------------------------------------------------------
  console.log('');
  console.log('[SEARCH] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log(`[SEARCH] ${passed}/${results.length} passed`);

  if (!all) {
    console.log('[SEARCH] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[SEARCH] All tests passed');
}

main().catch((err) => {
  console.error('[SEARCH] FATAL', err);
  process.exit(1);
});
