/**
 * Phase 3.28 — offline regression for the request-ID resolution boundary.
 *
 * Tests the pure `resolveRequestId` function and `REQUEST_ID_HEADER` constant
 * exported from @agentic/observability.
 *
 * No network. No database. No Temporal. No Next.js runtime. No LLM provider.
 * No credentials. No filesystem I/O. Safe to run repeatedly.
 *
 * The generated UUID values are intentionally nondeterministic — the tests
 * assert structural invariants, not exact UUID values.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-observability-requestid.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import {
  resolveRequestId,
  REQUEST_ID_HEADER,
} from '@agentic/observability';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const VALID_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Collected IDs are validated by the invariant check in test 11.
const collectedIds: string[] = [];

function collect(id: string): void {
  collectedIds.push(id);
}

async function main(): Promise<void> {
  console.log('[OBS] Phase 3.28 request-ID resolution tests');

  // 1. Valid short client ID preserved
  {
    const r = resolveRequestId('abc123');
    collect(r.id);
    const ok =
      r.id === 'abc123' &&
      r.fromClient === true &&
      r.replacedInvalid === false;
    record(
      '1. short valid ID preserved',
      ok,
      `id=${r.id} fromClient=${r.fromClient} replacedInvalid=${r.replacedInvalid}`
    );
  }

  // 2. Valid 128-char ID preserved
  {
    const input = 'a'.repeat(128);
    const r = resolveRequestId(input);
    collect(r.id);
    const ok =
      r.id === input &&
      r.fromClient === true &&
      r.replacedInvalid === false;
    record(
      '2. 128-char valid ID preserved',
      ok,
      `len=${r.id.length} fromClient=${r.fromClient}`
    );
  }

  // 3. Underscore accepted
  {
    const r = resolveRequestId('abc_def');
    collect(r.id);
    const ok = r.id === 'abc_def' && r.fromClient === true;
    record('3. underscore preserved', ok, `id=${r.id}`);
  }

  // 4. Hyphen accepted
  {
    const r = resolveRequestId('abc-def');
    collect(r.id);
    const ok = r.id === 'abc-def' && r.fromClient === true;
    record('4. hyphen preserved', ok, `id=${r.id}`);
  }

  // 5. Space → replaced
  {
    const input = 'abc def';
    const r = resolveRequestId(input);
    collect(r.id);
    const ok =
      r.id !== input &&
      r.fromClient === false &&
      r.replacedInvalid === true &&
      VALID_ID_RE.test(r.id);
    record(
      '5. space rejected and replaced',
      ok,
      `id=${r.id} replacedInvalid=${r.replacedInvalid}`
    );
  }

  // 6. Unicode / non-ASCII → replaced
  {
    const input = 'abc\u00e9def\u4f60\u597d';
    const r = resolveRequestId(input);
    collect(r.id);
    const ok =
      r.id !== input &&
      r.fromClient === false &&
      r.replacedInvalid === true;
    record(
      '6. non-ASCII rejected and replaced',
      ok,
      `id=${r.id} replacedInvalid=${r.replacedInvalid}`
    );
  }

  // 7. 129-char ID → replaced
  {
    const input = 'b'.repeat(129);
    const r = resolveRequestId(input);
    collect(r.id);
    const ok =
      r.id !== input &&
      r.fromClient === false &&
      r.replacedInvalid === true;
    record(
      '7. 129-char ID rejected and replaced',
      ok,
      `id=${r.id} replacedInvalid=${r.replacedInvalid}`
    );
  }

  // 8. Empty string → fresh ID
  {
    const r = resolveRequestId('');
    collect(r.id);
    const ok =
      r.fromClient === false &&
      r.replacedInvalid === false &&
      VALID_ID_RE.test(r.id);
    record(
      '8. empty string generates fresh ID',
      ok,
      `id=${r.id} fromClient=${r.fromClient} replacedInvalid=${r.replacedInvalid}`
    );
  }

  // 9. null → fresh ID
  {
    const r = resolveRequestId(null);
    collect(r.id);
    const ok =
      r.fromClient === false &&
      r.replacedInvalid === false &&
      VALID_ID_RE.test(r.id);
    record(
      '9. null generates fresh ID',
      ok,
      `id=${r.id} fromClient=${r.fromClient} replacedInvalid=${r.replacedInvalid}`
    );
  }

  // 10. undefined → fresh ID
  {
    const r = resolveRequestId(undefined);
    collect(r.id);
    const ok =
      r.fromClient === false &&
      r.replacedInvalid === false &&
      VALID_ID_RE.test(r.id);
    record(
      '10. undefined generates fresh ID',
      ok,
      `id=${r.id} fromClient=${r.fromClient} replacedInvalid=${r.replacedInvalid}`
    );
  }

  // 11. Invariant — every returned ID is valid
  {
    const invalid = collectedIds.filter((id) => !VALID_ID_RE.test(id));
    const ok = invalid.length === 0 && collectedIds.length >= 10;
    record(
      '11. invariant: every returned ID matches /^[A-Za-z0-9_-]{1,128}$/',
      ok,
      `total=${collectedIds.length} invalid=${invalid.length}`
    );
  }

  // 12. Two calls with invalid input produce distinct IDs
  {
    const a = resolveRequestId('bad id');
    const b = resolveRequestId('bad id');
    const ok = a.id !== b.id && VALID_ID_RE.test(a.id) && VALID_ID_RE.test(b.id);
    record(
      '12. invalid input produces distinct IDs across calls',
      ok,
      `a=${a.id} b=${b.id}`
    );
  }

  // 13. Header constant
  {
    const ok = REQUEST_ID_HEADER === 'x-request-id';
    record(
      '13. REQUEST_ID_HEADER equals "x-request-id"',
      ok,
      `value=${REQUEST_ID_HEADER}`
    );
  }

  // ---- Report -----------------------------------------------------------
  console.log('');
  console.log('[OBS] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log('[OBS] ' + passed + '/' + results.length + ' passed');

  if (results.length !== 13) {
    console.log('[OBS] EXPECTED 13 TESTS, GOT ' + results.length);
    process.exit(1);
  }
  if (!all) {
    console.log('[OBS] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[OBS] All tests passed');
}

main().catch((err) => {
  console.error('[OBS] FATAL', err);
  process.exit(1);
});
