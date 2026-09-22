/**
 * Phase 3.14 — LLM usage accounting, cost model, and task budget tests.
 *
 * Groups:
 *   1. Cost model — pure functions (no DB, no network)
 *   2. Budget check — pure function
 *   3. Repository — recordUsage, getTaskUsage, getOrganizationUsage
 *   4. Tenant isolation — RLS ensures org A cannot read org B
 *   5. Real Groq — single call through the raw OpenAIProvider; usage parsed
 *
 * Does NOT exercise the decorated provider inside a real Temporal Activity.
 * That is validated indirectly: the decorator is a pure pass-through outside
 * Activity context (see usageProvider.tryGetActivityContext), and its
 * post-call recordUsage path is exercised directly in Group 3.
 */

import { Pool } from 'pg';
import { z } from 'zod';
import {
  recordUsage,
  getTaskUsage,
  getOrganizationUsage,
  findTaskById,
} from '@agentic/database';
import {
  pricingKey,
  getModelPrice,
  estimateCost,
} from '../ai/costModel';
import {
  checkTaskBudget,
  UsageRecordingProvider,
  type UsageContext,
  type UsageContextResolver,
} from '../ai/usageProvider';
import { LLMProviderError, OpenAIProvider } from '@agentic/ai';

const superuserPool = new Pool({ connectionString: process.env.DATABASE_URL_SUPERUSER });

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

interface Fixture { userId: string; orgId: string; taskId: string; }

async function createFixture(label: string): Promise<Fixture> {
  const c = await superuserPool.connect();
  try {
    const tag = `p314-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const u = await c.query<{ id: string }>(
      `INSERT INTO auth.users (id,email,aud,role,created_at,updated_at)
       VALUES (gen_random_uuid(),$1,'authenticated','authenticated',now(),now())
       RETURNING id`, [`${tag}@example.com`]
    );
    const userId = u.rows[0].id;
    const o = await c.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`, [tag]
    );
    const orgId = o.rows[0].id;
    await c.query(
      `INSERT INTO app.organization_memberships (organization_id,user_id,role) VALUES ($1,$2,'owner')`,
      [orgId, userId]
    );
    const t = await c.query<{ id: string }>(
      `INSERT INTO app.tasks (organization_id,project_id,created_by,idempotency_key,status,workflow_kind,input)
       VALUES ($1,NULL,$2,$3,'RUNNING','research_company',$4) RETURNING id`,
      [orgId, userId, tag, JSON.stringify({ companyName: 'P314' })]
    );
    return { userId, orgId, taskId: t.rows[0].id };
  } finally {
    c.release();
  }
}

// ============ Group 1: cost model ============

function t1_pricingKeyNormalization(): void {
  console.log('[P314] T1: pricingKey normalization');
  const k1 = pricingKey('openai', 'openai/gpt-oss-20b');
  const k2 = pricingKey('OLLAMA', 'llama3.2:3b');
  const pass =
    k1 === 'OPENAI_OPENAI_GPT_OSS_20B' &&
    k2 === 'OLLAMA_LLAMA3_2_3B';
  record('T1 pricingKey normalization', pass, `k1=${k1} k2=${k2}`);
}

function t2_unknownPriceReturnsNull(): void {
  console.log('[P314] T2: unknown price returns null (non-ollama)');
  const price = getModelPrice('openai', 'definitely-not-configured-xyz');
  record('T2 unknown price = null', price === null, `price=${JSON.stringify(price)}`);
}

function t3_ollamaDefaultsToZero(): void {
  console.log('[P314] T3: ollama defaults to zero cost');
  const price = getModelPrice('ollama', 'llama3.2:3b');
  const pass = price !== null && price.inputPerMillion === 0 && price.outputPerMillion === 0;
  record('T3 ollama defaults zero', pass, `price=${JSON.stringify(price)}`);
}

function t4_estimateCostComputed(): void {
  console.log('[P314] T4: estimateCost computed from env pricing');
  // Set env for a fake model, verify computation, then clean up
  process.env.LLM_PRICE_TESTMODEL_TEST_MODEL_INPUT_PER_M = '10';
  process.env.LLM_PRICE_TESTMODEL_TEST_MODEL_OUTPUT_PER_M = '30';
  const cost = estimateCost('testmodel', 'test/model', 1_000_000, 500_000);
  delete process.env.LLM_PRICE_TESTMODEL_TEST_MODEL_INPUT_PER_M;
  delete process.env.LLM_PRICE_TESTMODEL_TEST_MODEL_OUTPUT_PER_M;
  // 1M input * $10/M = $10;  500k output * $30/M = $15;  total = $25
  const pass = cost === 25;
  record('T4 estimateCost', pass, `cost=${cost} expected=25`);
}

function t5_estimateCostUnknownModel(): void {
  console.log('[P314] T5: estimateCost for unknown model returns null');
  const cost = estimateCost('openai', 'no-pricing-configured-model', 1000, 500);
  record('T5 estimateCost unknown', cost === null, `cost=${cost}`);
}

// ============ Group 2: budget check ============

function t6_budgetUnder(): void {
  console.log('[P314] T6: checkTaskBudget under budget');
  try {
    checkTaskBudget(100, 200);
    record('T6 budget under', true, 'no throw');
  } catch (err) {
    record('T6 budget under', false, `threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function t7_budgetExceeded(): void {
  console.log('[P314] T7: checkTaskBudget at/over budget throws');
  try {
    checkTaskBudget(200, 200);
    record('T7 budget exceeded', false, 'no throw');
  } catch (err) {
    const ok = err instanceof LLMProviderError && err.code === 'BUDGET_EXCEEDED';
    record('T7 budget exceeded', ok, `code=${err instanceof LLMProviderError ? err.code : 'other'}`);
  }
}

function t8_budgetOver(): void {
  console.log('[P314] T8: checkTaskBudget over budget throws');
  try {
    checkTaskBudget(201, 200);
    record('T8 budget over', false, 'no throw');
  } catch (err) {
    const ok = err instanceof LLMProviderError && err.code === 'BUDGET_EXCEEDED';
    record('T8 budget over', ok, `code=${err instanceof LLMProviderError ? err.code : 'other'}`);
  }
}

// ============ Group 3: repository ============

async function t9_recordUsage(): Promise<void> {
  console.log('[P314] T9: recordUsage inserts');
  const fx = await createFixture('record');
  const r = await recordUsage({
    organizationId: fx.orgId,
    taskId: fx.taskId,
    operation: 'extract',
    provider: 'openai',
    model: 'openai/gpt-oss-20b',
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    estimatedCost: 0.001,
    idempotencyKey: `p314-t9-${Date.now()}`,
  });
  record('T9 recordUsage insert', r.recorded === true && r.id !== null, `recorded=${r.recorded} id=${r.id}`);
}

async function t10_duplicateIdempotency(): Promise<void> {
  console.log('[P314] T10: duplicate idempotency key ignored');
  const fx = await createFixture('dup');
  const key = `p314-t10-${Date.now()}`;
  const a = await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
    provider: 'openai', model: 'm', promptTokens: 1, completionTokens: 1,
    totalTokens: 2, estimatedCost: 0, idempotencyKey: key,
  });
  const b = await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
    provider: 'openai', model: 'm', promptTokens: 1, completionTokens: 1,
    totalTokens: 2, estimatedCost: 0, idempotencyKey: key,
  });
  const pass = a.recorded === true && b.recorded === false && b.id === null;
  record('T10 duplicate ignored', pass, `a=${a.recorded} b=${b.recorded}`);
}

async function t11_multipleDistinctKeys(): Promise<void> {
  console.log('[P314] T11: distinct idempotency keys produce distinct rows');
  const fx = await createFixture('distinct');
  const base = `p314-t11-${Date.now()}`;
  await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
    provider: 'openai', model: 'm', promptTokens: 10, completionTokens: 5,
    totalTokens: 15, estimatedCost: 0, idempotencyKey: base + ':a:1:0',
  });
  await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
    provider: 'openai', model: 'm', promptTokens: 20, completionTokens: 8,
    totalTokens: 28, estimatedCost: 0, idempotencyKey: base + ':a:1:1',
  });
  const usage = await getTaskUsage(fx.taskId, fx.orgId);
  const pass = usage.recordCount === 2 && usage.totalTokens === 43;
  record('T11 distinct keys', pass, `count=${usage.recordCount} tokens=${usage.totalTokens}`);
}

async function t12_missingUsageIsValid(): Promise<void> {
  console.log('[P314] T12: usage with null tokens is valid');
  const fx = await createFixture('nullusage');
  const r = await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
    provider: 'ollama', model: 'llama3.2:3b',
    promptTokens: null, completionTokens: null, totalTokens: null,
    estimatedCost: 0, idempotencyKey: `p314-t12-${Date.now()}`,
  });
  record('T12 null usage valid', r.recorded === true, `recorded=${r.recorded}`);
}

async function t13_getTaskUsage(): Promise<void> {
  console.log('[P314] T13: getTaskUsage sums correctly');
  const fx = await createFixture('taskusage');
  const base = `p314-t13-${Date.now()}`;
  for (let i = 0; i < 3; i++) {
    await recordUsage({
      organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
      provider: 'openai', model: 'm', promptTokens: 100, completionTokens: 50,
      totalTokens: 150, estimatedCost: 0, idempotencyKey: `${base}:${i}`,
    });
  }
  const usage = await getTaskUsage(fx.taskId, fx.orgId);
  const pass = usage.totalTokens === 450 && usage.recordCount === 3;
  record('T13 getTaskUsage', pass, `tokens=${usage.totalTokens} count=${usage.recordCount}`);
}

async function t14_orgBuckets(): Promise<void> {
  console.log('[P314] T14: getOrganizationUsage buckets');
  const fx = await createFixture('orgbuckets');
  const base = `p314-t14-${Date.now()}`;
  await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
    provider: 'openai', model: 'm1', promptTokens: 100, completionTokens: 50,
    totalTokens: 150, estimatedCost: 0, idempotencyKey: base + ':1',
  });
  await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'synthesize',
    provider: 'openai', model: 'm2', promptTokens: 200, completionTokens: 80,
    totalTokens: 280, estimatedCost: 0, idempotencyKey: base + ':2',
  });
  const summary = await getOrganizationUsage(fx.orgId);
  const pass =
    summary.total.totalTokens === 430 &&
    summary.total.recordCount === 2 &&
    summary.byOperation.length === 2 &&
    summary.byModel.length === 2;
  record('T14 org buckets', pass, `total=${summary.total.totalTokens} ops=${summary.byOperation.length} models=${summary.byModel.length}`);
}

// ============ Group 4: tenant isolation ============

async function t15_tenantIsolation(): Promise<void> {
  console.log('[P314] T15: tenant isolation');
  const A = await createFixture('tenantA');
  const B = await createFixture('tenantB');
  await recordUsage({
    organizationId: A.orgId, taskId: A.taskId, operation: 'extract',
    provider: 'openai', model: 'm', promptTokens: 1000, completionTokens: 500,
    totalTokens: 1500, estimatedCost: 0, idempotencyKey: `p314-t15a-${Date.now()}`,
  });
  await recordUsage({
    organizationId: B.orgId, taskId: B.taskId, operation: 'extract',
    provider: 'openai', model: 'm', promptTokens: 200, completionTokens: 100,
    totalTokens: 300, estimatedCost: 0, idempotencyKey: `p314-t15b-${Date.now()}`,
  });

  const aSummary = await getOrganizationUsage(A.orgId);
  const bSummary = await getOrganizationUsage(B.orgId);
  const aTaskUsage = await getTaskUsage(A.taskId, A.orgId);
  const bTaskUsage = await getTaskUsage(B.taskId, B.orgId);

  const pass =
    aSummary.total.totalTokens === 1500 &&
    bSummary.total.totalTokens === 300 &&
    aTaskUsage.totalTokens === 1500 &&
    bTaskUsage.totalTokens === 300;
  record('T15 tenant isolation', pass,
    `A=${aSummary.total.totalTokens} B=${bSummary.total.totalTokens}`);

  // Cross-tenant read using B's task id but A's org must return zero rows
  const cross = await getTaskUsage(B.taskId, A.orgId);
  const pass2 = cross.recordCount === 0;
  record('T15b cross-tenant read = 0', pass2, `count=${cross.recordCount}`);
}

// ============ Group 5: real Groq single-shot (optional) ============

async function t16_realGroqUsage(): Promise<void> {
  console.log('[P314] T16: real Groq single call parses usage');
  if (process.env.LLM_PROVIDER !== 'openai' || !process.env.OPENAI_API_KEY) {
    record('T16 real Groq usage', true, 'SKIPPED — no hosted provider configured');
    return;
  }
  const provider = new OpenAIProvider({
    apiKey: process.env.OPENAI_API_KEY,
    baseUrl: process.env.OPENAI_BASE_URL,
    defaultModel: process.env.OPENAI_MODEL,
    defaultTimeoutMs: process.env.OPENAI_TIMEOUT_MS ? Number(process.env.OPENAI_TIMEOUT_MS) : undefined,
  });
  try {
    const res = await provider.generate({
      prompt: 'Return ONLY this JSON object and nothing else: {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      maxTokens: 500,
    });
    const expected = (res.promptTokens ?? 0) + (res.completionTokens ?? 0);
    const pass =
      typeof res.promptTokens === 'number' &&
      typeof res.completionTokens === 'number' &&
      res.totalTokens === expected;
    record('T16 real Groq usage', pass,
      `prompt=${res.promptTokens} completion=${res.completionTokens} total=${res.totalTokens} expected=${expected}`);
  } catch (err) {
    record('T16 real Groq usage', false,
      `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
  }
}

// ============ Decorator helpers ============

function stubResolver(ctx: UsageContext | null): UsageContextResolver {
  return { async resolve() { return ctx; } };
}

// ============ Main ============

// ============ Group 6: decorator-level tests (resolver injection) ============

function makeStubContext(fixture: Fixture, opts?: { activityId?: string; attempt?: number; operation?: string }): UsageContext {
  return {
    taskId: fixture.taskId,
    organizationId: fixture.orgId,
    activityId: opts?.activityId ?? 'act-1',
    attempt: opts?.attempt ?? 1,
    operation: opts?.operation ?? 'extract',
  };
}

function makeFakeProvider() {
  const state = { calls: 0 };
  const provider: import('@agentic/ai').LLMProvider = {
    name: 'fake',
    async generate(_req) {
      state.calls += 1;
      return {
        text: '{}',
        parsed: {},
        model: 'fake-model',
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        latencyMs: 1,
      };
    },
  };
  return { provider, calls: () => state.calls };
}

async function t17_missingContextPassesThrough(): Promise<void> {
  console.log('[P314] T17: resolver returns null -> passthrough');
  const fake = makeFakeProvider();
  const decorated = new UsageRecordingProvider(fake.provider, stubResolver(null));
  const res = await decorated.generate({ prompt: 'x' });
  const pass = fake.calls() === 1 && res.text === '{}';
  record('T17 missing context passthrough', pass, 'calls=' + fake.calls() + ' text=' + res.text);
}

async function t18_callIndexDistinguishes(): Promise<void> {
  console.log('[P314] T18: callIndex distinguishes calls within one attempt');
  const fx = await createFixture('callindex');
  const ctx = makeStubContext(fx, { activityId: 'act-A', attempt: 1 });
  const fake = makeFakeProvider();
  const decorated = new UsageRecordingProvider(fake.provider, stubResolver(ctx));
  await decorated.generate({ prompt: 'x' });
  await decorated.generate({ prompt: 'x' });
  const usage = await getTaskUsage(fx.taskId, fx.orgId);
  const pass = fake.calls() === 2 && usage.recordCount === 2 && usage.totalTokens === 30;
  record('T18 callIndex distinct', pass, 'calls=' + fake.calls() + ' rows=' + usage.recordCount + ' tokens=' + usage.totalTokens);
}

async function t19_attemptDistinguishes(): Promise<void> {
  console.log('[P314] T19: attempt value produces distinct keys');
  const fx = await createFixture('attempt');
  const fake = makeFakeProvider();

  const ctx1 = makeStubContext(fx, { activityId: 'act-B', attempt: 1 });
  const dec1 = new UsageRecordingProvider(fake.provider, stubResolver(ctx1));
  await dec1.generate({ prompt: 'x' });

  const ctx2 = makeStubContext(fx, { activityId: 'act-B', attempt: 2 });
  const dec2 = new UsageRecordingProvider(fake.provider, stubResolver(ctx2));
  await dec2.generate({ prompt: 'x' });

  const usage = await getTaskUsage(fx.taskId, fx.orgId);
  const pass = usage.recordCount === 2 && usage.totalTokens === 30;
  record('T19 attempt distinct', pass, 'rows=' + usage.recordCount + ' tokens=' + usage.totalTokens);
}

async function t20_budgetBlocksProvider(): Promise<void> {
  console.log('[P314] T20: budget guard blocks provider call');
  const fx = await createFixture('budgetblock');

  const seed = 5000;
  await recordUsage({
    organizationId: fx.orgId, taskId: fx.taskId, operation: 'extract',
    provider: 'fake', model: 'fake-model',
    promptTokens: seed, completionTokens: 0, totalTokens: seed,
    estimatedCost: 0, idempotencyKey: 'p314-t20-seed-' + Date.now(),
  });

  const prev = process.env.LLM_MAX_TASK_TOKENS;
  process.env.LLM_MAX_TASK_TOKENS = '1000';
  try {
    const ctx = makeStubContext(fx, { activityId: 'act-C', attempt: 1 });
    const fake = makeFakeProvider();
    const decorated = new UsageRecordingProvider(fake.provider, stubResolver(ctx));
    let threw: unknown = null;
    try {
      await decorated.generate({ prompt: 'x' });
    } catch (err) {
      threw = err;
    }
    const isBudget = threw instanceof LLMProviderError && threw.code === 'BUDGET_EXCEEDED';
    const usage = await getTaskUsage(fx.taskId, fx.orgId);
    const pass = isBudget && fake.calls() === 0 && usage.recordCount === 1;
    record('T20 budget blocks provider', pass,
      'code=' + (threw instanceof LLMProviderError ? threw.code : 'other') +
      ' calls=' + fake.calls() + ' rows=' + usage.recordCount);
  } finally {
    if (prev === undefined) delete process.env.LLM_MAX_TASK_TOKENS;
    else process.env.LLM_MAX_TASK_TOKENS = prev;
  }
}

async function t21_realDecoratedCall(): Promise<void> {
  console.log('[P314] T21: real Groq through decorated provider');
  if (process.env.LLM_PROVIDER !== 'openai' || !process.env.OPENAI_API_KEY) {
    record('T21 real decorated call', true, 'SKIPPED — no hosted provider configured');
    return;
  }
  const fx = await createFixture('realdc');
  const ctx = makeStubContext(fx, { activityId: 'act-real', attempt: 1, operation: 'extract' });
  const { OpenAIProvider } = await import('@agentic/ai');
  const inner = new OpenAIProvider({
    apiKey: process.env.OPENAI_API_KEY,
    baseUrl: process.env.OPENAI_BASE_URL,
    defaultModel: process.env.OPENAI_MODEL,
    defaultTimeoutMs: process.env.OPENAI_TIMEOUT_MS ? Number(process.env.OPENAI_TIMEOUT_MS) : undefined,
  });
  const decorated = new UsageRecordingProvider(inner, stubResolver(ctx));
  try {
    const res = await decorated.generate({
      prompt: 'Return ONLY this JSON: {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      maxTokens: 500,
    });
    const usage = await getTaskUsage(fx.taskId, fx.orgId);
    const pass =
      res.parsed !== undefined &&
      usage.recordCount === 1 &&
      usage.totalTokens === (res.totalTokens ?? 0) &&
      usage.totalTokens > 0;
    record('T21 real decorated call', pass,
      'parsed=' + JSON.stringify(res.parsed) +
      ' tokens=' + res.totalTokens +
      ' recorded=' + usage.totalTokens +
      ' rows=' + usage.recordCount);
  } catch (err) {
    record('T21 real decorated call', false,
      'threw: ' + (err instanceof Error ? err.message.slice(0, 150) : String(err)));
  }
}

async function t22_realDecoratedMultiCall(): Promise<void> {
  console.log('[P314] T22: two real decorated calls produce distinct rows');
  if (process.env.LLM_PROVIDER !== 'openai' || !process.env.OPENAI_API_KEY) {
    record('T22 real multi-call', true, 'SKIPPED — no hosted provider configured');
    return;
  }
  const fx = await createFixture('realmulti');
  const ctx = makeStubContext(fx, { activityId: 'act-multi', attempt: 1, operation: 'extract' });
  const { OpenAIProvider } = await import('@agentic/ai');
  const inner = new OpenAIProvider({
    apiKey: process.env.OPENAI_API_KEY,
    baseUrl: process.env.OPENAI_BASE_URL,
    defaultModel: process.env.OPENAI_MODEL,
    defaultTimeoutMs: process.env.OPENAI_TIMEOUT_MS ? Number(process.env.OPENAI_TIMEOUT_MS) : undefined,
  });
  const decorated = new UsageRecordingProvider(inner, stubResolver(ctx));
  try {
    const a = await decorated.generate({
      prompt: 'Return ONLY this JSON: {"a": 1}',
      schema: z.object({ a: z.number() }),
      maxTokens: 500,
    });
    const b = await decorated.generate({
      prompt: 'Return ONLY this JSON: {"b": 2}',
      schema: z.object({ b: z.number() }),
      maxTokens: 500,
    });
    const usage = await getTaskUsage(fx.taskId, fx.orgId);
    const expectedTotal = (a.totalTokens ?? 0) + (b.totalTokens ?? 0);
    const pass = usage.recordCount === 2 && usage.totalTokens === expectedTotal;
    record('T22 real multi-call', pass,
      'rows=' + usage.recordCount + ' recorded=' + usage.totalTokens + ' expected=' + expectedTotal);
  } catch (err) {
    record('T22 real multi-call', false,
      'threw: ' + (err instanceof Error ? err.message.slice(0, 150) : String(err)));
  }
}

async function main(): Promise<void> {
  console.log('[P314] Phase 3.14 usage/cost/budget tests');

  t1_pricingKeyNormalization();
  t2_unknownPriceReturnsNull();
  t3_ollamaDefaultsToZero();
  t4_estimateCostComputed();
  t5_estimateCostUnknownModel();
  t6_budgetUnder();
  t7_budgetExceeded();
  t8_budgetOver();

  await t9_recordUsage();
  await t10_duplicateIdempotency();
  await t11_multipleDistinctKeys();
  await t12_missingUsageIsValid();
  await t13_getTaskUsage();
  await t14_orgBuckets();
  await t15_tenantIsolation();
  await t16_realGroqUsage();
  await t17_missingContextPassesThrough();
  await t18_callIndexDistinguishes();
  await t19_attemptDistinguishes();
  await t20_budgetBlocksProvider();
  await t21_realDecoratedCall();
  await t22_realDecoratedMultiCall();

  console.log('');
  console.log('[P314] Results:');
  let all = true;
  for (const r of results) {
    console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}: ${r.detail}`);
    if (!r.pass) all = false;
  }
  await superuserPool.end();
  if (!all) throw new Error('Phase 3.14 tests FAILED');
  console.log('[P314] All tests passed');
}

main().catch((e) => { console.error('[P314] FATAL', e); process.exit(1); });
