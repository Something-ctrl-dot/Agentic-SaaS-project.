/**
 * Phase 3.29 — offline regression for audit logical event key derivation.
 *
 * Tests the pure `deriveLogicalEventKey` function and its validator
 * behavior against the actual production implementation exported from
 * @agentic/database.
 *
 * No network. No database. No Temporal. No Next.js runtime. No LLM provider.
 * No credentials. No filesystem I/O. Safe to run repeatedly.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-audit-logical-key.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import {
  deriveLogicalEventKey,
  AuditMetadataError,
  type DeriveLogicalEventKeyInput,
} from '@agentic/database';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const MAX_KEY_LEN = 255;

// Collected valid-case outputs, validated by test 18.
const collectedKeys: string[] = [];
function collect(key: string): void {
  collectedKeys.push(key);
}

function expectThrows(
  name: string,
  fn: () => void,
  requiredSubstrings: string[]
): void {
  try {
    fn();
    record(name, false, 'expected throw, got success');
  } catch (err) {
    const isAuditError = err instanceof AuditMetadataError;
    const msg = err instanceof Error ? err.message : String(err);
    const missing = requiredSubstrings.filter((s) => !msg.includes(s));
    const ok = isAuditError && missing.length === 0;
    record(
      name,
      ok,
      `isAuditMetadataError=${isAuditError} missing=[${missing.join(',')}] msg="${msg.slice(0, 100)}"`
    );
  }
}

async function main(): Promise<void> {
  console.log('[AUDIT-KEY] Phase 3.29 logical event key tests');

  // 1. task.created
  {
    const key = deriveLogicalEventKey({ eventType: 'task.created', taskId: 'T1' });
    collect(key);
    record(
      '1. task.created -> task.created:T1',
      key === 'task.created:T1',
      `key=${key}`
    );
  }

  // 2. task.cancel.requested with version 1
  {
    const key = deriveLogicalEventKey({
      eventType: 'task.cancel.requested',
      taskId: 'T1',
      version: 1,
    });
    collect(key);
    record(
      '2. task.cancel.requested v1 -> task.cancel.requested:T1:v1',
      key === 'task.cancel.requested:T1:v1',
      `key=${key}`
    );
  }

  // 3. task.completed with version 2
  {
    const key = deriveLogicalEventKey({
      eventType: 'task.completed',
      taskId: 'T1',
      version: 2,
    });
    collect(key);
    record(
      '3. task.completed v2 -> task.completed:T1:v2',
      key === 'task.completed:T1:v2',
      `key=${key}`
    );
  }

  // 4. task.failed with version 0 (boundary: 0 is valid)
  {
    const key = deriveLogicalEventKey({
      eventType: 'task.failed',
      taskId: 'T1',
      version: 0,
    });
    collect(key);
    record(
      '4. task.failed v0 -> task.failed:T1:v0 (version 0 valid)',
      key === 'task.failed:T1:v0',
      `key=${key}`
    );
  }

  // 5. research.company.requested
  {
    const key = deriveLogicalEventKey({
      eventType: 'research.company.requested',
      taskId: 'T1',
    });
    collect(key);
    record(
      '5. research.company.requested -> research.company.requested:T1',
      key === 'research.company.requested:T1',
      `key=${key}`
    );
  }

  // 6. rate_limit.rejected
  {
    const key = deriveLogicalEventKey({
      eventType: 'rate_limit.rejected',
      requestId: 'R1',
    });
    collect(key);
    record(
      '6. rate_limit.rejected -> rate_limit.rejected:R1',
      key === 'rate_limit.rejected:R1',
      `key=${key}`
    );
  }

  // 7. concurrency_limit.rejected
  {
    const key = deriveLogicalEventKey({
      eventType: 'concurrency_limit.rejected',
      requestId: 'R1',
    });
    collect(key);
    record(
      '7. concurrency_limit.rejected -> concurrency_limit.rejected:R1',
      key === 'concurrency_limit.rejected:R1',
      `key=${key}`
    );
  }

  // 8. Determinism
  {
    const input: DeriveLogicalEventKeyInput = {
      eventType: 'task.completed',
      taskId: 'T1',
      version: 3,
    };
    const a = deriveLogicalEventKey(input);
    const b = deriveLogicalEventKey(input);
    record(
      '8. determinism: same input -> same key',
      a === b,
      `a=${a} b=${b}`
    );
  }

  // 9. Different taskId -> different key
  {
    const a = deriveLogicalEventKey({
      eventType: 'task.completed',
      taskId: 'T1',
      version: 1,
    });
    const b = deriveLogicalEventKey({
      eventType: 'task.completed',
      taskId: 'T2',
      version: 1,
    });
    record(
      '9. different taskId -> different key',
      a !== b,
      `a=${a} b=${b}`
    );
  }

  // 10. Different version -> different key
  {
    const a = deriveLogicalEventKey({
      eventType: 'task.completed',
      taskId: 'T1',
      version: 1,
    });
    const b = deriveLogicalEventKey({
      eventType: 'task.completed',
      taskId: 'T1',
      version: 2,
    });
    record(
      '10. different version -> different key',
      a !== b,
      `a=${a} b=${b}`
    );
  }

  // 11. Different eventType -> different key
  {
    const a = deriveLogicalEventKey({ eventType: 'task.created', taskId: 'T1' });
    const b = deriveLogicalEventKey({
      eventType: 'task.completed',
      taskId: 'T1',
      version: 1,
    });
    record(
      '11. different eventType -> different key',
      a !== b,
      `a=${a} b=${b}`
    );
  }

  // 12. task.created without taskId throws
  expectThrows(
    '12. task.created without taskId throws',
    () => {
      deriveLogicalEventKey({ eventType: 'task.created' });
    },
    ['taskId', 'task.created']
  );

  // 13. task.created with empty taskId throws
  expectThrows(
    '13. task.created with empty taskId throws',
    () => {
      deriveLogicalEventKey({ eventType: 'task.created', taskId: '' });
    },
    ['taskId', 'task.created']
  );

  // 14. task.completed without version throws
  expectThrows(
    '14. task.completed without version throws',
    () => {
      deriveLogicalEventKey({ eventType: 'task.completed', taskId: 'T1' });
    },
    ['version', 'task.completed']
  );

  // 15. task.completed with version -1 throws
  expectThrows(
    '15. task.completed version -1 throws',
    () => {
      deriveLogicalEventKey({
        eventType: 'task.completed',
        taskId: 'T1',
        version: -1,
      });
    },
    ['version', 'task.completed']
  );

  // 16. task.completed with version NaN throws
  expectThrows(
    '16. task.completed version NaN throws',
    () => {
      deriveLogicalEventKey({
        eventType: 'task.completed',
        taskId: 'T1',
        version: NaN,
      });
    },
    ['version', 'task.completed']
  );

  // 17. task.completed with version Infinity throws
  expectThrows(
    '17. task.completed version Infinity throws',
    () => {
      deriveLogicalEventKey({
        eventType: 'task.completed',
        taskId: 'T1',
        version: Infinity,
      });
    },
    ['version', 'task.completed']
  );

  // 18. Invariant across all collected valid outputs
  {
    const invalids: string[] = [];
    for (const k of collectedKeys) {
      if (typeof k !== 'string') invalids.push('non-string');
      else if (k.length === 0) invalids.push('empty');
      else if (k.length > MAX_KEY_LEN) invalids.push('too-long:' + k.length);
    }
    const ok = invalids.length === 0 && collectedKeys.length >= 7;
    record(
      '18. invariant: non-empty string, length <= 255',
      ok,
      `collected=${collectedKeys.length} invalids=${invalids.join(',') || 'none'}`
    );
  }

  // 19. rate_limit.rejected without requestId throws
  expectThrows(
    '19. rate_limit.rejected without requestId throws',
    () => {
      deriveLogicalEventKey({ eventType: 'rate_limit.rejected' });
    },
    ['requestId', 'rate_limit.rejected']
  );

  // ---- Report -----------------------------------------------------------
  console.log('');
  console.log('[AUDIT-KEY] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log('[AUDIT-KEY] ' + passed + '/' + results.length + ' passed');

  if (results.length !== 19) {
    console.log('[AUDIT-KEY] EXPECTED 19 TESTS, GOT ' + results.length);
    process.exit(1);
  }
  if (!all) {
    console.log('[AUDIT-KEY] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[AUDIT-KEY] All tests passed');
}

main().catch((err) => {
  console.error('[AUDIT-KEY] FATAL', err);
  process.exit(1);
});
