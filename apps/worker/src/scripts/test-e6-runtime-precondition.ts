/**
 * V2-G.8 / E6 — Runtime precondition diagnostic (I/O layer).
 *
 * Read-only. Does NOT:
 *   - create/delete database records
 *   - create auth users
 *   - call the E4 harness
 *   - start workflows or poll Temporal
 *   - call LLM completions
 *   - perform a research request
 *   - modify .env
 *   - print credential values
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e6-runtime-precondition.ts
 *
 * Exit codes: 0 = READY, 1 = BLOCKED.
 */

import * as net from 'node:net';
import { validateWorkerStartupEnv } from '../env';
import {
  classifyDiagnostic,
  formatDiagnosticReport,
  type DiagnosticInput,
  type EnvCheckInput,
  type NetCheckInput,
} from './e6-diagnostics';

const NEXT_URL = process.env.NEXT_URL || 'http://localhost:3000';
const TCP_TIMEOUT_MS = 2000;
const HTTP_TIMEOUT_MS = 2000;

function envPresent(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = env[name];
  return typeof v === 'string' && v.length > 0;
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* noop */ }
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

async function httpProbe(url: string, timeoutMs: number): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function buildEnvChecks(env: NodeJS.ProcessEnv): EnvCheckInput[] {
  const out: EnvCheckInput[] = [];

  for (const name of ['DATABASE_URL_SUPERUSER', 'DATABASE_URL', 'DATABASE_URL_DISPATCHER']) {
    out.push({ name, category: 'REQUIRED', present: envPresent(env, name) });
  }

  const llm = ((env.LLM_PROVIDER ?? 'ollama').trim().toLowerCase()) || 'ollama';
  const search = ((env.SEARCH_PROVIDER ?? 'searxng').trim().toLowerCase()) || 'searxng';

  if (llm === 'openai') {
    out.push({ name: 'OPENAI_API_KEY', category: 'CONDITIONAL', present: envPresent(env, 'OPENAI_API_KEY') });
  }
  if (search === 'searxng') {
    out.push({ name: 'SEARXNG_URL', category: 'CONDITIONAL', present: envPresent(env, 'SEARXNG_URL') });
  } else if (search === 'brave') {
    out.push({ name: 'BRAVE_SEARCH_API_KEY', category: 'CONDITIONAL', present: envPresent(env, 'BRAVE_SEARCH_API_KEY') });
  }

  for (const name of ['NEXT_URL', 'TEMPORAL_ADDRESS', 'TASK_QUEUE', 'LLM_PROVIDER', 'SEARCH_PROVIDER']) {
    out.push({ name, category: 'DEFAULTED', present: envPresent(env, name) });
  }

  for (const name of ['VERIFY_BRIEF_MIN_SUPPORTED_RATIO', 'VERIFY_BRIEF_REJECT_ON_CONTRADICTION']) {
    out.push({ name, category: 'OPTIONAL', present: envPresent(env, name) });
  }

  return out;
}

async function main(): Promise<void> {
  const env = process.env;

  console.log('[E6] Runtime precondition diagnostic');
  console.log('[E6] NEXT_URL: ' + NEXT_URL);

  try {
    validateWorkerStartupEnv(env);
    console.log('[E6] pipeline env validation: OK');
  } catch (err) {
    console.log(
      '[E6] pipeline env validation: FAIL — ' +
        (err instanceof Error ? err.message : String(err))
    );
  }

  const envChecks = buildEnvChecks(env);

  const tcp: NetCheckInput[] = [
    { name: 'Next.js', target: 'localhost:3000', status: (await tcpProbe('localhost', 3000, TCP_TIMEOUT_MS)) ? 'PASS' : 'FAIL' },
    { name: 'Postgres', target: 'localhost:5432', status: (await tcpProbe('localhost', 5432, TCP_TIMEOUT_MS)) ? 'PASS' : 'FAIL' },
    { name: 'Temporal server', target: 'localhost:7233', status: (await tcpProbe('localhost', 7233, TCP_TIMEOUT_MS)) ? 'PASS' : 'FAIL' },
  ];

  const healthUrl = `${NEXT_URL}/api/health`;
  const http: NetCheckInput[] = [
    { name: 'Web health', target: healthUrl, status: (await httpProbe(healthUrl, HTTP_TIMEOUT_MS)) ? 'PASS' : 'FAIL' },
  ];

  const llm = ((env.LLM_PROVIDER ?? 'ollama').trim().toLowerCase()) || 'ollama';
  const search = ((env.SEARCH_PROVIDER ?? 'searxng').trim().toLowerCase()) || 'searxng';

  const provider: NetCheckInput[] = [
    { name: 'LLM provider readiness', target: llm, status: 'NOT_VERIFIED' },
    { name: 'Search provider readiness', target: search, status: 'NOT_VERIFIED' },
  ];

  const input: DiagnosticInput = { env: envChecks, tcp, http, provider };
  const result = classifyDiagnostic(input);

  console.log('');
  console.log(formatDiagnosticReport(result));
  console.log('');

  process.exit(result.verdict === 'READY' ? 0 : 1);
}

main().catch((err) => {
  console.error('[E6] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
