/**
 * Phase 3.12.1 — activity-level retry-delay mapping.
 *
 * Run twice, once per case:
 *   P3121_RETRY_AFTER="5" npx ts-node --transpile-only src/scripts/test-p3121-activity.ts
 *   P3121_RETRY_AFTER=""  npx ts-node --transpile-only src/scripts/test-p3121-activity.ts
 *
 * Each invocation uses a fresh process (avoids the memoized provider singleton),
 * points OPENAI_BASE_URL at a local 429 fake server, and calls
 * extractClaimsActivity. It verifies the thrown ApplicationFailure:
 *   - has nonRetryable=false
 *   - has nextRetryDelay when Retry-After was present (clamped to [5000, 60000])
 *   - has NO nextRetryDelay when Retry-After was absent
 */
import http from 'http';

const raw = process.env.P3121_RETRY_AFTER;
const hasRetry = raw !== undefined && raw !== '';

async function startFake(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    const headers: Record<string, string> = { 'Content-Type': 'text/plain' };
    if (hasRetry) headers['Retry-After'] = String(raw);
    res.writeHead(429, headers);
    res.end('rate limited');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
  };
}

async function main(): Promise<void> {
  const fake = await startFake();
  process.env.LLM_PROVIDER = 'openai';
  process.env.OPENAI_API_KEY = 'sk-test-p3121';
  process.env.OPENAI_BASE_URL = fake.url;
  process.env.OPENAI_MODEL = 'fake';
  process.env.OPENAI_TIMEOUT_MS = '5000';

  const { extractClaimsActivity } = await import('../activities/extractClaimsActivity');
  const { ApplicationFailure } = await import('@temporalio/common');

  const input = {
    sourceId: 'src-p3121-1',
    source: {
      url: 'https://example.com/x',
      finalUrl: 'https://example.com/x',
      title: 't',
      text: 'Stripe is a payment infrastructure company based in San Francisco. It was founded in 2010 by Patrick and John Collison.',
      httpStatus: 200,
      contentHash: 'h',
      retrievedAt: new Date().toISOString(),
    },
  };

  let caught: unknown = null;
  try {
    await extractClaimsActivity(input);
  } catch (err) {
    caught = err;
  }
  await fake.close();

  const isAf = caught instanceof ApplicationFailure;
  const nonRetryable = isAf ? (caught as InstanceType<typeof ApplicationFailure>).nonRetryable : null;
  const nrd = isAf ? (caught as InstanceType<typeof ApplicationFailure>).nextRetryDelay : null;
  // Temporal Duration is a number (ms) or a duration string; our use is always ms.
  const nrdMs = typeof nrd === 'number' ? nrd : null;

  const label = hasRetry ? 'retry-after=' + raw : 'no-retry-after';
  console.log('[P3121] case=' + label);
  console.log('[P3121] isApplicationFailure=' + isAf);
  console.log('[P3121] nonRetryable=' + nonRetryable);
  console.log('[P3121] nextRetryDelayMs=' + nrdMs);

  if (hasRetry) {
    const expected = Math.min(60000, Math.max(5000, Number.parseInt(String(raw), 10) * 1000));
    const pass = isAf && nonRetryable === false && nrdMs === expected;
    console.log('[P3121] expected_ms=' + expected);
    console.log('[P3121] RESULT=' + (pass ? 'PASS' : 'FAIL'));
    if (!pass) process.exit(1);
  } else {
    const pass = isAf && nonRetryable === false && nrdMs === null;
    console.log('[P3121] RESULT=' + (pass ? 'PASS' : 'FAIL'));
    if (!pass) process.exit(1);
  }
}

main().catch((e) => {
  console.error('[P3121] FATAL', e);
  process.exit(1);
});
