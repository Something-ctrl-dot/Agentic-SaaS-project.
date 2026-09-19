/**
 * Phase 3.2 — ToolRegistry smoke tests.
 */

import { z } from 'zod';
import {
  ToolRegistry,
  ToolRegistryError,
  ToolDefinition,
  ToolExecutionContext,
} from '@agentic/ai';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const echoSchema = z.object({ message: z.string() });

const echoTool: ToolDefinition<{ message: string }, { message: string }> = {
  name: 'echo',
  description: 'Returns the input message unchanged',
  inputSchema: echoSchema,
  async execute(input) {
    return { message: input.message };
  },
};

const ctx: ToolExecutionContext = {
  organizationId: 'org-test',
  taskId: 'task-test',
};

async function test1_registerAndLookup(): Promise<void> {
  console.log('[TOOLS] Test 1: register + lookup');
  const registry = new ToolRegistry();
  registry.register(echoTool);
  const has = registry.has('echo');
  const fetched = registry.get('echo');
  const pass = has === true && fetched === (echoTool as unknown as ToolDefinition);
  record('1 register + lookup', pass, `has=${has}, sameRef=${fetched === (echoTool as unknown as ToolDefinition)}`);
}

async function test2_listImmutable(): Promise<void> {
  console.log('[TOOLS] Test 2: list + immutability');
  const registry = new ToolRegistry();
  registry.register(echoTool);
  const listed = registry.list();
  const pass =
    listed.length === 1 &&
    listed[0].name === 'echo' &&
    Object.isFrozen(listed);
  let mutationThrew = false;
  try {
    (listed as unknown as ToolDefinition[]).push(echoTool);
  } catch {
    mutationThrew = true;
  }
  record('2 list + immutability', pass && mutationThrew, `length=${listed.length}, frozen=${Object.isFrozen(listed)}, mutationRejected=${mutationThrew}`);
}

async function test3_duplicateRejected(): Promise<void> {
  console.log('[TOOLS] Test 3: duplicate registration');
  const registry = new ToolRegistry();
  registry.register(echoTool);
  let threwCode: string | null = null;
  try {
    registry.register(echoTool);
  } catch (err) {
    if (err instanceof ToolRegistryError) threwCode = err.code;
  }
  const pass = threwCode === 'DUPLICATE_TOOL' && registry.list().length === 1;
  record('3 duplicate rejected', pass, `errorCode=${threwCode}, listLength=${registry.list().length}`);
}

async function test4_unknownTool(): Promise<void> {
  console.log('[TOOLS] Test 4: unknown tool');
  const registry = new ToolRegistry();
  let threwCode: string | null = null;
  try {
    registry.get('does-not-exist');
  } catch (err) {
    if (err instanceof ToolRegistryError) threwCode = err.code;
  }
  const pass = threwCode === 'UNKNOWN_TOOL' && registry.has('does-not-exist') === false;
  record('4 unknown tool', pass, `errorCode=${threwCode}`);
}

async function test5_schemaBoundary(): Promise<void> {
  console.log('[TOOLS] Test 5: schema validation boundary');
  const registry = new ToolRegistry();
  registry.register(echoTool);
  const tool = registry.get('echo');

  const good = tool.inputSchema.safeParse({ message: 'hello' });
  const bad = tool.inputSchema.safeParse({ message: 123 });
  const missing = tool.inputSchema.safeParse({});

  const pass = good.success && !bad.success && !missing.success;
  record(
    '5 schema boundary',
    pass,
    `good=${good.success}, badType=${bad.success}, missing=${missing.success}`
  );
}

async function test6_execute(): Promise<void> {
  console.log('[TOOLS] Test 6: execution via registry');
  const registry = new ToolRegistry();
  registry.register(echoTool);
  const tool = registry.get('echo');
  const input = tool.inputSchema.parse({ message: 'hello' });
  const output = (await tool.execute(input, ctx)) as { message: string };
  const pass = output.message === 'hello';
  record('6 execution', pass, `output=${JSON.stringify(output)}`);
}

async function main(): Promise<void> {
  console.log('[TOOLS] Phase 3.2 ToolRegistry tests');
  await test1_registerAndLookup();
  await test2_listImmutable();
  await test3_duplicateRejected();
  await test4_unknownTool();
  await test5_schemaBoundary();
  await test6_execute();

  console.log('');
  console.log('[TOOLS] Results:');
  let allPassed = true;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (!r.pass) allPassed = false;
  }
  if (!allPassed) throw new Error('ToolRegistry tests FAILED');
  console.log('[TOOLS] All tests passed');
}

main().catch((err) => {
  console.error('[TOOLS] FAILED:', err);
  process.exit(1);
});
