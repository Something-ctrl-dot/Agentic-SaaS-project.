/**
 * Phase 3.3 — WebSearchTool integration tests.
 *
 * PREREQUISITES:
 *   - SearXNG running: docker compose up -d searxng
 *   - SEARXNG_URL set (defaults to http://localhost:8081)
 */

import http from 'http';
import {
  createWebSearchTool,
  SearXNGClient,
  ToolError,
} from '@agentic/ai';
import { z } from 'zod';

const SEARXNG_URL = process.env.SEARXNG_URL || 'http://localhost:8081';
const SEARXNG_TIMEOUT_MS = process.env.SEARXNG_TIMEOUT_MS
  ? Number(process.env.SEARXNG_TIMEOUT_MS)
  : 10000;

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const ctx = { organizationId: 'org-test', taskId: 'task-test' };

async function test1_basicSearch(): Promise<void> {
  console.log('[SEARCH] Test 1: basic search');
  try {
    const tool = createWebSearchTool({ baseUrl: SEARXNG_URL, timeoutMs: SEARXNG_TIMEOUT_MS });
    const input = tool.inputSchema.parse({ query: 'Anthropic AI company', maxResults: 5 });
    const out = (await tool.execute(input, ctx)) as { results: Array<{ url: string; title: string; snippet: string; rank: number; provider: string; retrievedAt: string }> };

    const allValid =
      out.results.length > 0 &&
      out.results.every((r) => /^https?:\/\//.test(r.url)) &&
      out.results.every((r) => r.provider === 'searxng') &&
      out.results.every((r) => typeof r.rank === 'number' && r.rank >= 1) &&
      out.results.every((r) => typeof r.retrievedAt === 'string') &&
      out.results.length <= 5;

    record('1 basic search', allValid, `count=${out.results.length}, first=${out.results[0]?.url || 'none'}`);
  } catch (err) {
    record('1 basic search', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function test2_resultLimiting(): Promise<void> {
  console.log('[SEARCH] Test 2: result limiting');
  try {
    const tool = createWebSearchTool({ baseUrl: SEARXNG_URL, timeoutMs: SEARXNG_TIMEOUT_MS });
    const input = tool.inputSchema.parse({ query: 'Anthropic AI company', maxResults: 3 });
    const out = (await tool.execute(input, ctx)) as { results: unknown[] };
    const pass = out.results.length <= 3;
    record('2 result limiting', pass, `count=${out.results.length} (max=3)`);
  } catch (err) {
    record('2 result limiting', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function test3_whitespaceNormalization(): Promise<void> {
  console.log('[SEARCH] Test 3: whitespace normalization');
  try {
    const tool = createWebSearchTool({ baseUrl: SEARXNG_URL, timeoutMs: SEARXNG_TIMEOUT_MS });
    const input = tool.inputSchema.parse({ query: '   Anthropic   ', maxResults: 3 });
    const parsed = input as { query: string };
    const out = (await tool.execute(input, ctx)) as { results: unknown[] };
    const pass = parsed.query === 'Anthropic' && out.results.length > 0;
    record('3 whitespace normalization', pass, `trimmed="${parsed.query}", count=${out.results.length}`);
  } catch (err) {
    record('3 whitespace normalization', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function test4_invalidInput(): Promise<void> {
  console.log('[SEARCH] Test 4: invalid input');
  try {
    const tool = createWebSearchTool({ baseUrl: SEARXNG_URL, timeoutMs: SEARXNG_TIMEOUT_MS });

    const empty = tool.inputSchema.safeParse({ query: '   ' });
    const overlong = tool.inputSchema.safeParse({ query: 'a'.repeat(501) });
    const tooMany = tool.inputSchema.safeParse({ query: 'test', maxResults: 999 });
    const tooFew = tool.inputSchema.safeParse({ query: 'test', maxResults: 0 });
    const wrongType = tool.inputSchema.safeParse({ query: 'test', maxResults: 'five' });

    const pass = !empty.success && !overlong.success && !tooMany.success && !tooFew.success && !wrongType.success;
    record(
      '4 invalid input',
      pass,
      `empty=${empty.success}, overlong=${overlong.success}, tooMany=${tooMany.success}, tooFew=${tooFew.success}, wrongType=${wrongType.success}`
    );
  } catch (err) {
    record('4 invalid input', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function test5_deduplication(): Promise<void> {
  console.log('[SEARCH] Test 5: deduplication via fake client');

  const fakeServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        query: 'test',
        results: [
          { url: 'https://example.com/page', title: 'First', content: 'A' },
          { url: 'https://example.com/page/', title: 'Duplicate trailing slash', content: 'A' },
          { url: 'https://example.com/page', title: 'Exact duplicate', content: 'A' },
          { url: 'https://other.com/x', title: 'Different', content: 'B' },
        ],
      })
    );
  });

  await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = fakeServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const tool = createWebSearchTool({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 5000 });
    const input = tool.inputSchema.parse({ query: 'test', maxResults: 10 });
    const out = (await tool.execute(input, ctx)) as { results: Array<{ url: string }> };
    const pass = out.results.length === 2;
    record('5 deduplication', pass, `count=${out.results.length} (expected 2), urls=${JSON.stringify(out.results.map((r) => r.url))}`);
  } catch (err) {
    record('5 deduplication', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
  }
}

async function test6_unavailableService(): Promise<void> {
  console.log('[SEARCH] Test 6: unavailable service');
  try {
    const tool = createWebSearchTool({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 });
    const input = tool.inputSchema.parse({ query: 'test' });
    let errCode: string | null = null;
    try {
      await tool.execute(input, ctx);
    } catch (err) {
      if (err instanceof ToolError) errCode = err.code;
    }
    const pass = errCode === 'UNAVAILABLE';
    record('6 unavailable service', pass, `errorCode=${errCode}`);
  } catch (err) {
    record('6 unavailable service', false, `unexpected: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function test7_directClient(): Promise<void> {
  console.log('[SEARCH] Test 7: direct SearXNG client');
  try {
    const client = new SearXNGClient({ baseUrl: SEARXNG_URL, timeoutMs: SEARXNG_TIMEOUT_MS });
    const raw = await client.search('Anthropic AI company', 5);
    const pass = raw.length > 0 && raw.every((r) => /^https?:\/\//.test(r.url));
    record('7 direct client', pass, `count=${raw.length}`);
  } catch (err) {
    record('7 direct client', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('[SEARCH] Phase 3.3 WebSearchTool integration tests');
  console.log(`[SEARCH] SEARXNG_URL=${SEARXNG_URL}`);

  await test1_basicSearch();
  await test2_resultLimiting();
  await test3_whitespaceNormalization();
  await test4_invalidInput();
  await test5_deduplication();
  await test6_unavailableService();
  await test7_directClient();

  console.log('');
  console.log('[SEARCH] Results:');
  let allPassed = true;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (!r.pass) allPassed = false;
  }
  if (!allPassed) throw new Error('WebSearchTool tests FAILED');
  console.log('[SEARCH] All tests passed');
}

main().catch((err) => {
  console.error('[SEARCH] FAILED:', err);
  process.exit(1);
});
