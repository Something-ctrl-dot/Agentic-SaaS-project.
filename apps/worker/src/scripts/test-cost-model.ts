/**
 * Phase 3.27 — offline cost-model and budget regression tests.
 *
 * Tests the pure cost-model functions (pricingKey, getModelPrice, estimateCost)
 * and the pure budget check (checkTaskBudget).
 *
 * No network. No database. No Temporal. No LLM provider. No credentials.
 * No filesystem. process.env is snapshotted and restored around every test
 * to isolate LLM_PRICE_* mutations.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-cost-model.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import {
  pricingKey,
  getModelPrice,
  estimateCost,
} from '../ai/costModel';
import { checkTaskBudget } from '../ai/usageProvider';
import { LLMProviderError } from '@agentic/ai';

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
// Env isolation helpers — only LLM_PRICE_* keys are touched
// ---------------------------------------------------------------------------

const PRICING_PREFIX = 'LLM_PRICE_';

function snapshotPricingEnv(): Record<string, string> {
  const snap: Record<string, string> = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(PRICING_PREFIX)) {
      const v = process.env[key];
      if (v !== undefined) snap[key] = v;
    }
  }
  return snap;
}

function clearPricingEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(PRICING_PREFIX)) {
      delete process.env[key];
    }
  }
}

function restorePricingEnv(snap: Record<string, string>): void {
  clearPricingEnv();
  for (const [k, v] of Object.entries(snap)) {
    process.env[k] = v;
  }
}

function withIsolatedEnv(
  sets: Record<string, string | undefined>,
  fn: () => void
): void {
  const snap = snapshotPricingEnv();
  clearPricingEnv();
  try {
    for (const [k, v] of Object.entries(sets)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    restorePricingEnv(snap);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[COST] Phase 3.27 cost model + budget regression tests');

  // 1. pricingKey normalization for the documented example
  withIsolatedEnv({}, () => {
    const key = pricingKey('openai', 'openai/gpt-oss-20b');
    record(
      '1. pricingKey openai/openai/gpt-oss-20b -> OPENAI_OPENAI_GPT_OSS_20B',
      key === 'OPENAI_OPENAI_GPT_OSS_20B',
      'key=' + key
    );
  });

  // 2. pricingKey handles lowercase + special chars
  withIsolatedEnv({}, () => {
    const key = pricingKey('OpenAI', 'gpt-4o-mini');
    record(
      '2. pricingKey handles case and non-alnum',
      key === 'OPENAI_GPT_4O_MINI',
      'key=' + key
    );
  });

  // 3. ollama without env -> {0, 0}
  withIsolatedEnv({}, () => {
    const p = getModelPrice('ollama', 'llama3');
    const ok = p !== null && p.inputPerMillion === 0 && p.outputPerMillion === 0;
    record(
      '3. getModelPrice ollama without env -> {0, 0}',
      ok,
      'price=' + JSON.stringify(p)
    );
  });

  // 4. non-ollama without env -> null
  withIsolatedEnv({}, () => {
    const p = getModelPrice('openai', 'phase327-a');
    record(
      '4. getModelPrice non-ollama without env -> null',
      p === null,
      'price=' + JSON.stringify(p)
    );
  });

  // 5. reads both env vars when set
  withIsolatedEnv(
    {
      LLM_PRICE_OPENAI_PHASE327_B_INPUT_PER_M: '1.5',
      LLM_PRICE_OPENAI_PHASE327_B_OUTPUT_PER_M: '6',
    },
    () => {
      const p = getModelPrice('openai', 'phase327-b');
      const ok = p !== null && p.inputPerMillion === 1.5 && p.outputPerMillion === 6;
      record(
        '5. getModelPrice reads both env vars',
        ok,
        'price=' + JSON.stringify(p)
      );
    }
  );

  // 6. only output configured -> {0, x}
  withIsolatedEnv(
    { LLM_PRICE_OPENAI_PHASE327_C_OUTPUT_PER_M: '6' },
    () => {
      const p = getModelPrice('openai', 'phase327-c');
      const ok = p !== null && p.inputPerMillion === 0 && p.outputPerMillion === 6;
      record(
        '6. getModelPrice only output configured -> {0, x}',
        ok,
        'price=' + JSON.stringify(p)
      );
    }
  );

  // 7. non-numeric env value -> null
  withIsolatedEnv(
    {
      LLM_PRICE_OPENAI_PHASE327_D_INPUT_PER_M: 'not-a-number',
      LLM_PRICE_OPENAI_PHASE327_D_OUTPUT_PER_M: '5',
    },
    () => {
      const p = getModelPrice('openai', 'phase327-d');
      record(
        '7. getModelPrice non-numeric env -> null',
        p === null,
        'price=' + JSON.stringify(p)
      );
    }
  );

  // 8. estimateCost null when pricing null
  withIsolatedEnv({}, () => {
    const c = estimateCost('openai', 'phase327-e', 100, 100);
    record(
      '8. estimateCost null when price null',
      c === null,
      'cost=' + c
    );
  });

  // 9. estimateCost computes correctly
  withIsolatedEnv(
    {
      LLM_PRICE_OPENAI_PHASE327_F_INPUT_PER_M: '1',
      LLM_PRICE_OPENAI_PHASE327_F_OUTPUT_PER_M: '2',
    },
    () => {
      const c = estimateCost('openai', 'phase327-f', 1_000_000, 1_000_000);
      const ok = c !== null && Math.abs(c - 3) < 1e-9;
      record(
        '9. estimateCost (in/1M)*inPrice + (out/1M)*outPrice',
        ok,
        'cost=' + c
      );
    }
  );

  // 10. null/undefined tokens treated as 0
  withIsolatedEnv(
    {
      LLM_PRICE_OPENAI_PHASE327_G_INPUT_PER_M: '10',
      LLM_PRICE_OPENAI_PHASE327_G_OUTPUT_PER_M: '10',
    },
    () => {
      const c = estimateCost('openai', 'phase327-g', null, undefined);
      const ok = c !== null && c === 0;
      record(
        '10. estimateCost treats null/undefined tokens as 0',
        ok,
        'cost=' + c
      );
    }
  );

  // 11. checkTaskBudget passes when observed < budget
  withIsolatedEnv({}, () => {
    try {
      checkTaskBudget(99, 100);
      record('11. checkTaskBudget observed<budget -> pass', true, 'no throw');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record('11. checkTaskBudget observed<budget -> pass', false, 'threw: ' + msg);
    }
  });

  // 12. checkTaskBudget throws BUDGET_EXCEEDED when observed >= budget
  withIsolatedEnv({}, () => {
    try {
      checkTaskBudget(100, 100);
      record(
        '12. checkTaskBudget observed>=budget -> BUDGET_EXCEEDED',
        false,
        'expected throw, got none'
      );
    } catch (err) {
      const isLLM = err instanceof LLMProviderError;
      const code = isLLM ? (err as { code?: string }).code : '';
      record(
        '12. checkTaskBudget observed>=budget -> BUDGET_EXCEEDED',
        isLLM && code === 'BUDGET_EXCEEDED',
        'code=' + code
      );
    }
  });

  // 13. determinism
  withIsolatedEnv(
    {
      LLM_PRICE_OPENAI_PHASE327_H_INPUT_PER_M: '0.5',
      LLM_PRICE_OPENAI_PHASE327_H_OUTPUT_PER_M: '1.5',
    },
    () => {
      const a = estimateCost('openai', 'phase327-h', 500_000, 250_000);
      const b = estimateCost('openai', 'phase327-h', 500_000, 250_000);
      const ok = a !== null && b !== null && a === b;
      record(
        '13. determinism: identical inputs -> identical result',
        ok,
        'a=' + a + ' b=' + b
      );
    }
  );

  // ---- Report -----------------------------------------------------------
  console.log('');
  console.log('[COST] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log('[COST] ' + passed + '/' + results.length + ' passed');

  if (results.length !== 13) {
    console.log('[COST] EXPECTED 13 TESTS, GOT ' + results.length);
    process.exit(1);
  }
  if (!all) {
    console.log('[COST] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[COST] All tests passed');
}

main().catch((err) => {
  console.error('[COST] FATAL', err);
  process.exit(1);
});
