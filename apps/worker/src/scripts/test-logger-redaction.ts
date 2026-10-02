/**
 * Phase 3.31 — offline regression for logger redaction.
 *
 * Exercises the existing public `createLogger()` API from
 * @agentic/observability and, through it, the private `redact()` helper
 * that filters every emitted log line.
 *
 * Technique: temporarily intercept `console.log` / `console.warn` /
 * `console.error`, capture the emitted JSON line, parse it, and assert on
 * the parsed object. Originals are always restored in `finally`.
 *
 * No DB. No Temporal. No network. No DNS. No Next.js. No LLM. No
 * credentials. No filesystem I/O. Safe to run repeatedly.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-logger-redaction.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { createLogger } from '@agentic/observability';
import type { LogContext, Logger } from '@agentic/observability';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

// ---------------------------------------------------------------------------
// Console capture helper — one log line at a time
// ---------------------------------------------------------------------------

interface CaptureResult {
  parsed: Record<string, unknown> | null;
  raw: string | null;
  parseError: boolean;
}

function captureOne(
  context: LogContext,
  emit: (logger: Logger) => void
): CaptureResult {
  const captured: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;

  try {
    console.log = ((m: unknown) => {
      if (typeof m === 'string') captured.push(m);
    }) as typeof console.log;
    console.warn = ((m: unknown) => {
      if (typeof m === 'string') captured.push(m);
    }) as typeof console.warn;
    console.error = ((m: unknown) => {
      if (typeof m === 'string') captured.push(m);
    }) as typeof console.error;

    const logger = createLogger(context);
    emit(logger);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }

  if (captured.length === 0) {
    return { parsed: null, raw: null, parseError: false };
  }
  const line = captured[captured.length - 1];
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    return { parsed, raw: line, parseError: false };
  } catch {
    return { parsed: null, raw: line, parseError: true };
  }
}

const BASE_CONTEXT: LogContext = {
  service: 'worker',
  component: 'test-logger-redaction',
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[LOG-REDACT] Phase 3.31 logger redaction tests');

  // ---- Denylist — 12 tests (1-12) ----------------------------------------
  const denylist = [
    'password',
    'token',
    'api_key',
    'apikey',
    'authorization',
    'cookie',
    'secret',
    'prompt',
    'pageText',
    'page_content',
    'response',
    'body',
  ];

  denylist.forEach((key, idx) => {
    const meta: Record<string, unknown> = { [key]: 'should-not-appear' };
    const { parsed, parseError, raw } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', meta);
    });
    const hasKey =
      parsed !== null &&
      Object.prototype.hasOwnProperty.call(parsed, key);
    const ok = !parseError && parsed !== null && !hasKey;
    const n = idx + 1;
    record(
      `${n}. redacts "${key}"`,
      ok,
      ok
        ? `key absent (raw len=${raw?.length ?? 0})`
        : `leaked=${hasKey} parseError=${parseError}`
    );
  });

  // ---- Value handling — 7 tests (13-19) ----------------------------------

  // 13. Long string truncated to 512 chars + "…"
  {
    const long = 'a'.repeat(600);
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', { longVal: long });
    });
    const v = parsed?.longVal;
    const ok =
      typeof v === 'string' &&
      v.length === 513 &&
      v.endsWith('…') &&
      v.slice(0, 512) === 'a'.repeat(512);
    record(
      '13. truncates string > 512 chars to 512 + ellipsis',
      ok,
      `len=${typeof v === 'string' ? v.length : 'n/a'} endsWithEllipsis=${typeof v === 'string' ? v.endsWith('…') : 'n/a'}`
    );
  }

  // 14. Short string preserved
  {
    const short = 'short-value-123';
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', { shortVal: short });
    });
    const ok = parsed?.shortVal === short;
    record(
      '14. preserves short string verbatim',
      ok,
      `value=${JSON.stringify(parsed?.shortVal)}`
    );
  }

  // 15. null preserved
  {
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', { nullVal: null });
    });
    const ok =
      parsed !== null &&
      Object.prototype.hasOwnProperty.call(parsed, 'nullVal') &&
      parsed.nullVal === null;
    record(
      '15. preserves null value',
      ok,
      `nullVal=${JSON.stringify(parsed?.nullVal)} hasKey=${parsed ? Object.prototype.hasOwnProperty.call(parsed, 'nullVal') : false}`
    );
  }

  // 16. undefined dropped
  {
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', { undefVal: undefined });
    });
    const ok =
      parsed !== null &&
      !Object.prototype.hasOwnProperty.call(parsed, 'undefVal');
    record(
      '16. drops undefined key',
      ok,
      `hasKey=${parsed ? Object.prototype.hasOwnProperty.call(parsed, 'undefVal') : false}`
    );
  }

  // 17. Array -> '[array]'
  {
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', { arrVal: [1, 2, 3] });
    });
    const ok = parsed?.arrVal === '[array]';
    record(
      '17. collapses array to "[array]"',
      ok,
      `value=${JSON.stringify(parsed?.arrVal)}`
    );
  }

  // 18. Object -> '[object]'
  {
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', { objVal: { nested: true } });
    });
    const ok = parsed?.objVal === '[object]';
    record(
      '18. collapses object to "[object]"',
      ok,
      `value=${JSON.stringify(parsed?.objVal)}`
    );
  }

  // 19. Number and boolean unchanged
  {
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event', { numVal: 42, boolVal: true });
    });
    const ok = parsed?.numVal === 42 && parsed?.boolVal === true;
    record(
      '19. passes through number and boolean unchanged',
      ok,
      `num=${parsed?.numVal} bool=${parsed?.boolVal}`
    );
  }

  // ---- Structural — 5 tests (20-24) --------------------------------------

  // 20. Valid JSON
  {
    const { parsed, parseError } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event');
    });
    const ok = !parseError && parsed !== null;
    record(
      '20. emitted line is valid JSON',
      ok,
      `parsed=${parsed !== null} parseError=${parseError}`
    );
  }

  // 21. Required fields present
  {
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info('test.event');
    });
    const required = ['ts', 'level', 'service', 'component', 'event'];
    const missing = required.filter(
      (k) => !parsed || !Object.prototype.hasOwnProperty.call(parsed, k)
    );
    const ok = missing.length === 0;
    record(
      '21. emitted record contains ts/level/service/component/event',
      ok,
      missing.length === 0
        ? 'all present'
        : `missing=[${missing.join(',')}]`
    );
  }

  // 22. level reflects info/warn/error
  {
    const infoRec = captureOne(BASE_CONTEXT, (l) => l.info('e'));
    const warnRec = captureOne(BASE_CONTEXT, (l) => l.warn('e'));
    const errRec = captureOne(BASE_CONTEXT, (l) => l.error('e'));
    const ok =
      infoRec.parsed?.level === 'info' &&
      warnRec.parsed?.level === 'warn' &&
      errRec.parsed?.level === 'error';
    record(
      '22. level reflects info/warn/error',
      ok,
      `info=${infoRec.parsed?.level} warn=${warnRec.parsed?.level} error=${errRec.parsed?.level}`
    );
  }

  // 23. event preserved verbatim
  {
    const event = 'custom.event:with-colons';
    const { parsed } = captureOne(BASE_CONTEXT, (l) => {
      l.info(event);
    });
    const ok = parsed?.event === event;
    record(
      '23. preserves event string verbatim',
      ok,
      `event=${JSON.stringify(parsed?.event)}`
    );
  }

  // 24. Determinism modulo ts
  {
    const meta = { a: 1, b: 'two', c: true };
    const first = captureOne(BASE_CONTEXT, (l) => l.info('same.event', meta));
    const second = captureOne(BASE_CONTEXT, (l) => l.info('same.event', meta));
    if (!first.parsed || !second.parsed) {
      record(
        '24. determinism modulo ts',
        false,
        `firstParsed=${first.parsed !== null} secondParsed=${second.parsed !== null}`
      );
    } else {
      const strip = (r: Record<string, unknown>) => {
        const { ts: _ts, ...rest } = r;
        void _ts;
        return JSON.stringify(rest);
      };
      const a = strip(first.parsed);
      const b = strip(second.parsed);
      const ok = a === b;
      record(
        '24. determinism modulo ts',
        ok,
        ok ? 'JSON-identical after removing ts' : `a=${a} b=${b}`
      );
    }
  }

  // ---- Report ------------------------------------------------------------
  console.log('');
  console.log('[LOG-REDACT] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log('[LOG-REDACT] ' + passed + '/' + results.length + ' passed');

  if (results.length !== 24) {
    console.log('[LOG-REDACT] EXPECTED 24 TESTS, GOT ' + results.length);
    process.exit(1);
  }
  if (!all) {
    console.log('[LOG-REDACT] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[LOG-REDACT] All tests passed');
}

main().catch((err) => {
  console.error('[LOG-REDACT] FATAL', err);
  process.exit(1);
});
