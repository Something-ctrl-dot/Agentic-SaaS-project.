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
  OpenAIProvider,
  LLMProviderError,
} from '@agentic/ai';
import { ApplicationFailure } from '@temporalio/common';
import { getLLMProvider, selectLLMProvider } from '../ai/client';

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

async function testE(): Promise<void> {
  console.log('[LLM] Test E: default provider (no LLM_PROVIDER) is ollama');
  try {
    const provider = selectLLMProvider({});
    const pass = provider instanceof OllamaProvider && provider.name === 'ollama';
    record('E default provider ollama', pass, 'name=' + provider.name);
  } catch (err) {
    record('E default provider ollama', false, 'threw: ' + (err instanceof Error ? err.message : String(err)));
  }
}

async function testF(): Promise<void> {
  console.log('[LLM] Test F: LLM_PROVIDER=ollama selects Ollama');
  try {
    const provider = selectLLMProvider({ LLM_PROVIDER: 'ollama' });
    const pass = provider instanceof OllamaProvider && !(provider instanceof OpenAIProvider);
    record('F explicit ollama', pass, 'name=' + provider.name);
  } catch (err) {
    record('F explicit ollama', false, 'threw: ' + (err instanceof Error ? err.message : String(err)));
  }
}

async function testG(): Promise<void> {
  console.log('[LLM] Test G: LLM_PROVIDER=openai with key selects OpenAI');
  try {
    const provider = selectLLMProvider({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test-abc' });
    const pass = provider instanceof OpenAIProvider && provider.name === 'openai';
    record('G explicit openai', pass, 'name=' + provider.name);
  } catch (err) {
    record('G explicit openai', false, 'threw: ' + (err instanceof Error ? err.message : String(err)));
  }
}

async function testH(): Promise<void> {
  console.log('[LLM] Test H: LLM_PROVIDER=openai without key fails clearly (non-retryable)');
  try {
    selectLLMProvider({ LLM_PROVIDER: 'openai' });
    record('H missing key rejected', false, 'expected throw, got success');
  } catch (err) {
    const isAf = err instanceof ApplicationFailure;
    const msg = err instanceof Error ? err.message : String(err);
    const mentionsVar = msg.includes('OPENAI_API_KEY');
    const nonRetryable = isAf && (err as ApplicationFailure).nonRetryable === true;
    const pass = isAf && mentionsVar && nonRetryable;
    record('H missing key rejected', pass, 'isAf=' + isAf + ' mentionsVar=' + mentionsVar + ' nonRetryable=' + nonRetryable);
  }
}

async function testI(): Promise<void> {
  console.log('[LLM] Test I: unsupported provider fails fast (no silent fallback)');
  try {
    selectLLMProvider({ LLM_PROVIDER: 'anthropic' });
    record('I unsupported provider', false, 'expected throw, got success');
  } catch (err) {
    const isAf = err instanceof ApplicationFailure;
    const msg = err instanceof Error ? err.message : String(err);
    const mentionsUnsupported = msg.includes('anthropic') && msg.includes('Unsupported');
    const pass = isAf && mentionsUnsupported;
    record('I unsupported provider', pass, 'isAf=' + isAf + ' msg="' + msg.slice(0, 80) + '"');
  }
}

async function testJ(): Promise<void> {
  console.log('[LLM] Test J: LLM_PROVIDER is case/whitespace tolerant');
  try {
    const p1 = selectLLMProvider({ LLM_PROVIDER: '  OLLAMA  ' });
    const p2 = selectLLMProvider({ LLM_PROVIDER: 'OLLAMA' });
    const pass = p1 instanceof OllamaProvider && p2 instanceof OllamaProvider;
    record('J case tolerance', pass, 'p1=' + p1.name + ' p2=' + p2.name);
  } catch (err) {
    record('J case tolerance', false, 'threw: ' + (err instanceof Error ? err.message : String(err)));
  }
}

async function testK(): Promise<void> {
  console.log('[LLM] Test K: OpenAI adapter happy path with schema');
  const fake = await startFakeServer((req, res) => {
    if (req.url !== '/chat/completions') { res.writeHead(404); res.end(); return; }
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'fake-openai',
        choices: [{ message: { content: JSON.stringify({ company: 'Anthropic', industry: 'AI' }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  try {
    const provider = new OpenAIProvider({ apiKey: 'sk-test-abc', baseUrl: fake.url, defaultModel: 'fake' });
    const schema = z.object({ company: z.string(), industry: z.string() });
    const res = await provider.generate({ prompt: 'irrelevant', schema });
    const parsed = res.parsed as z.infer<typeof schema>;
    const pass = parsed.company === 'Anthropic' && parsed.industry === 'AI' && res.model === 'fake-openai';
    record('K openai happy path', pass, 'parsed=' + JSON.stringify(res.parsed));
  } catch (err) {
    record('K openai happy path', false, 'threw: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    await fake.close();
  }
}

async function testL(): Promise<void> {
  console.log('[LLM] Test L: OpenAI adapter HTTP error maps to HTTP');
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('internal error');
  });
  try {
    const provider = new OpenAIProvider({ apiKey: 'sk-test-abc', baseUrl: fake.url, defaultModel: 'fake' });
    let threwCode: string | null = null;
    try {
      await provider.generate({ prompt: 'irrelevant' });
    } catch (err) {
      if (err instanceof LLMProviderError) threwCode = err.code;
    }
    record('L openai HTTP error', threwCode === 'HTTP', 'code=' + threwCode);
  } finally {
    await fake.close();
  }
}

async function testM(): Promise<void> {
  console.log('[LLM] Test M: OpenAI adapter timeout maps to TIMEOUT');
  const fake = await startFakeServer((_req, res) => {
    setTimeout(() => { try { res.writeHead(200); res.end('{}'); } catch (e) {} }, 2000);
  });
  try {
    const provider = new OpenAIProvider({ apiKey: 'sk-test-abc', baseUrl: fake.url, defaultModel: 'fake', defaultTimeoutMs: 200 });
    let threwCode: string | null = null;
    try {
      await provider.generate({ prompt: 'irrelevant' });
    } catch (err) {
      if (err instanceof LLMProviderError) threwCode = err.code;
    }
    record('M openai timeout', threwCode === 'TIMEOUT', 'code=' + threwCode);
  } finally {
    await fake.close();
  }
}

async function testN(): Promise<void> {
  console.log('[LLM] Test N: OpenAI adapter schema failure retries exactly once');
  let callCount = 0;
  const fake = await startFakeServer((_req, res) => {
    callCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'fake',
      choices: [{ message: { content: JSON.stringify({ wrong_field: 'value' }) } }],
    }));
  });
  try {
    const provider = new OpenAIProvider({ apiKey: 'sk-test-abc', baseUrl: fake.url, defaultModel: 'fake' });
    const schema = z.object({ company: z.string() });
    let threwCode: string | null = null;
    try {
      await provider.generate({ prompt: 'irrelevant', schema });
    } catch (err) {
      if (err instanceof LLMProviderError) threwCode = err.code;
    }
    const pass = callCount === 2 && threwCode === 'SCHEMA_VALIDATION';
    record('N openai schema retry', pass, 'calls=' + callCount + ' code=' + threwCode);
  } finally {
    await fake.close();
  }
}

async function testO(): Promise<void> {
  console.log('[LLM] Test O: API key never appears in thrown error messages');
  const SECRET = 'sk-super-secret-do-not-leak-abc123';
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('backend failure');
  });
  try {
    const provider = new OpenAIProvider({ apiKey: SECRET, baseUrl: fake.url, defaultModel: 'fake' });
    let errorMessage = '';
    try {
      await provider.generate({ prompt: 'irrelevant' });
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    const containsSecret = errorMessage.includes(SECRET);
    const pass = errorMessage.length > 0 && !containsSecret;
    record('O api key not leaked', pass, 'msgLen=' + errorMessage.length + ' containsSecret=' + containsSecret);
  } finally {
    await fake.close();
  }
}

async function testP(): Promise<void> {
  console.log('[LLM] Test P: OpenAI adapter missing choices -> INVALID_RESPONSE');
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'fake' }));
  });
  try {
    const provider = new OpenAIProvider({ apiKey: 'sk-test-abc', baseUrl: fake.url, defaultModel: 'fake' });
    let threwCode: string | null = null;
    try {
      await provider.generate({ prompt: 'irrelevant' });
    } catch (err) {
      if (err instanceof LLMProviderError) threwCode = err.code;
    }
    record('P openai invalid response', threwCode === 'INVALID_RESPONSE', 'code=' + threwCode);
  } finally {
    await fake.close();
  }
}

async function testQ(): Promise<void> {
  console.log('[LLM] Test Q: Groq-style base URL -> /openai/v1/chat/completions (no /v1 doubling)');
  let observedUrl = '';
  const fake = await startFakeServer((req, res) => {
    observedUrl = req.url || '';
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'fake-groq',
        choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
      }));
    });
  });
  try {
    const provider = new OpenAIProvider({
      apiKey: 'sk-test',
      baseUrl: fake.url + '/openai/v1',
      defaultModel: 'fake',
    });
    const res = await provider.generate({
      prompt: 'irrelevant',
      schema: z.object({ ok: z.boolean() }),
    });
    const pass = observedUrl === '/openai/v1/chat/completions' && !!res.parsed;
    record('Q groq-style url', pass, 'observed=' + observedUrl);
  } catch (err) {
    record('Q groq-style url', false, 'threw: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    await fake.close();
  }
}

async function testR(): Promise<void> {
  console.log('[LLM] Test R: OpenAI-style base URL -> /v1/chat/completions');
  let observedUrl = '';
  const fake = await startFakeServer((req, res) => {
    observedUrl = req.url || '';
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'fake-openai',
        choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
      }));
    });
  });
  try {
    const provider = new OpenAIProvider({
      apiKey: 'sk-test',
      baseUrl: fake.url + '/v1',
      defaultModel: 'fake',
    });
    const res = await provider.generate({
      prompt: 'irrelevant',
      schema: z.object({ ok: z.boolean() }),
    });
    const pass = observedUrl === '/v1/chat/completions' && !!res.parsed;
    record('R openai-style url', pass, 'observed=' + observedUrl);
  } catch (err) {
    record('R openai-style url', false, 'threw: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    await fake.close();
  }
}

async function testRateLimit(
  label: string,
  status: number,
  retryAfter: string | null,
  expectedMs: number | undefined
): Promise<void> {
  const fake = await startFakeServer((_req, res) => {
    const headers: Record<string, string> = { 'Content-Type': 'text/plain' };
    if (retryAfter !== null) headers['Retry-After'] = retryAfter;
    res.writeHead(status, headers);
    res.end('rate limited');
  });
  try {
    const provider = new OpenAIProvider({ apiKey: 'sk-test', baseUrl: fake.url, defaultModel: 'fake' });
    let caught: unknown = null;
    try {
      await provider.generate({ prompt: 'irrelevant' });
    } catch (err) {
      caught = err;
    }
    if (caught instanceof LLMProviderError) {
      const pass = caught.retryAfterMs === expectedMs;
      record(label, pass, 'code=' + caught.code + ' retryAfterMs=' + caught.retryAfterMs);
    } else {
      record(label, false, 'no throw or wrong type');
    }
  } finally {
    await fake.close();
  }
}

async function testS(): Promise<void> {
  console.log('[LLM] Test S: 429 + Retry-After: 1 -> 5000 (floor)');
  await testRateLimit('S 429 retry-after=1 (floor)', 429, '1', 5000);
}

async function testT(): Promise<void> {
  console.log('[LLM] Test T: 429 + Retry-After: 10 -> 10000');
  await testRateLimit('T 429 retry-after=10', 429, '10', 10000);
}

async function testU(): Promise<void> {
  console.log('[LLM] Test U: 429 + Retry-After: 120 -> 60000 (cap)');
  await testRateLimit('U 429 retry-after=120 (cap)', 429, '120', 60000);
}

async function testV(): Promise<void> {
  console.log('[LLM] Test V: 429 without Retry-After -> undefined');
  await testRateLimit('V 429 no-retry-after', 429, null, undefined);
}

async function testW(): Promise<void> {
  console.log('[LLM] Test W: 500 (non-429) with Retry-After header -> no retryAfterMs');
  await testRateLimit('W 500 no-retryAfterMs', 500, '10', undefined);
}

async function main(): Promise<void> {
  console.log('[LLM] Phase 3.1 provider smoke tests');
  await testA();
  await testB();
  await testC();
  await testD();
  await testE();
  await testF();
  await testG();
  await testH();
  await testI();
  await testJ();
  await testK();
  await testL();
  await testM();
  await testN();
  await testO();
  await testP();
  await testQ();
  await testR();
  await testS();
  await testT();
  await testU();
  await testV();
  await testW();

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
