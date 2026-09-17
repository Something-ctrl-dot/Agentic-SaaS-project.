/**
 * Phase 3.1 — LLM provider smoke tests.
 *
 * Tests A, B: exercise the real Ollama provider.
 * Tests C, D: use a local fake HTTP server (no production code changes).
 */

import http from 'http';
import { z } from 'zod';
import {
  OllamaProvider,
  LLMProviderError,
} from '@agentic/ai';
import { getLLMProvider } from '../ai/client';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

async function startFakeServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind fake server');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

async function testA(): Promise<void> {
  console.log('[LLM] Test A: simple generation');
  try {
    const provider = getLLMProvider();
    const res = await provider.generate({ prompt: 'Say "hello" in one word.' });
    const pass =
      typeof res.text === 'string' &&
      res.text.trim().length > 0 &&
      typeof res.model === 'string' &&
      typeof res.latencyMs === 'number';
    record('A simple generation', pass, `text=${JSON.stringify(res.text.slice(0, 40))}, model=${res.model}, latencyMs=${res.latencyMs}`);
  } catch (err) {
    record('A simple generation', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function testB(): Promise<void> {
  console.log('[LLM] Test B: structured output');
  const schema = z.object({
    company: z.string(),
    industry: z.string(),
    founded: z.number().nullable(),
  });
  try {
    const provider = getLLMProvider();
    const res = await provider.generate({
      prompt: 'Return ONLY valid JSON: {"company": string, "industry": string, "founded": number or null}. Anthropic is an AI safety company founded in 2021.',
      schema,
    });
    const parsed = res.parsed as z.infer<typeof schema>;
    const pass =
      !!res.parsed &&
      typeof parsed.company === 'string' &&
      typeof parsed.industry === 'string' &&
      (typeof parsed.founded === 'number' || parsed.founded === null);
    record('B structured output', pass, `parsed=${JSON.stringify(res.parsed)}`);
  } catch (err) {
    record('B structured output', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function testC(): Promise<void> {
  console.log('[LLM] Test C: schema-failure retry (exactly one)');
  let callCount = 0;
  const fake = await startFakeServer((_req, res) => {
    callCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'fake-model',
      response: JSON.stringify({ wrong_field: 'value' }),
      done: true,
      prompt_eval_count: 10,
      eval_count: 5,
    }));
  });

  try {
    const provider = new OllamaProvider({ baseUrl: fake.url, defaultModel: 'fake' });
    const schema = z.object({ company: z.string() });
    let threwCode: string | null = null;
    try {
      await provider.generate({ prompt: 'irrelevant', schema });
    } catch (err) {
      if (err instanceof LLMProviderError) threwCode = err.code;
    }
    const pass = callCount === 2 && threwCode === 'SCHEMA_VALIDATION';
    record('C schema-failure retry', pass, `callCount=${callCount}, errorCode=${threwCode}`);
  } finally {
    await fake.close();
  }
}

async function testD(): Promise<void> {
  console.log('[LLM] Test D: HTTP error surfaces as HTTP provider error');
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('internal error');
  });

  try {
    const provider = new OllamaProvider({ baseUrl: fake.url, defaultModel: 'fake' });
    let threwCode: string | null = null;
    try {
      await provider.generate({ prompt: 'irrelevant' });
    } catch (err) {
      if (err instanceof LLMProviderError) threwCode = err.code;
    }
    const pass = threwCode === 'HTTP';
    record('D HTTP error', pass, `errorCode=${threwCode}`);
  } finally {
    await fake.close();
  }
}

async function main(): Promise<void> {
  console.log('[LLM] Phase 3.1 provider smoke tests');
  await testA();
  await testB();
  await testC();
  await testD();

  console.log('');
  console.log('[LLM] Results:');
  let allPassed = true;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (!r.pass) allPassed = false;
  }
  if (!allPassed) throw new Error('LLM provider smoke tests FAILED');
  console.log('[LLM] All tests passed');
}

main().catch((err) => {
  console.error('[LLM] FAILED:', err);
  process.exit(1);
});
