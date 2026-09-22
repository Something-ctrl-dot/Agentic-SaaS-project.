/**
 * Phase 3.13 — lifecycle convergence validation.
 *
 * For each terminal workflow outcome (COMPLETED, FAILED, CANCELLED):
 *   1. Create a task + workflow_run at RUNNING.
 *   2. Start a real Temporal workflow (pingWorkflow with a test mode).
 *   3. Wait for the workflow to reach a terminal state.
 *   4. Invoke processStaleWorkflowCandidate on the candidate.
 *   5. Assert both app.tasks.status and app.workflow_runs.status are terminal
 *      and consistent.
 *
 * Uses the existing pingWorkflow — no new workflow is created.
 */

import { Pool } from 'pg';
import { Client, Connection } from '@temporalio/client';
import {
  findTaskByIdAdmin,
  findWorkflowRunByTaskIdAdmin,
  createDispatchPendingWorkflowRun,
} from '@agentic/database';
import { processStaleWorkflowCandidate } from '../dispatcher/cancellationReconciler';
import type { CancellationCandidate } from '@agentic/database';

const superuserPool = new Pool({ connectionString: process.env.DATABASE_URL_SUPERUSER });
const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';

interface Fixture { userId: string; orgId: string; taskId: string; workflowId: string; }

const results: { name: string; pass: boolean; detail: string }[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

async function createFixture(label: string): Promise<Fixture> {
  const c = await superuserPool.connect();
  try {
    const tag = `p313-${label}-${Date.now()}`;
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
       VALUES ($1,NULL,$2,$3,'RUNNING','research_company',$4)
       RETURNING id`,
      [orgId, userId, tag, JSON.stringify({ companyName: 'P313Test' })]
    );
    const taskId = t.rows[0].id;
    const workflowId = `p313-${taskId}`;
    await createDispatchPendingWorkflowRun(taskId, orgId, workflowId);
    await c.query(
      `UPDATE app.workflow_runs SET status='RUNNING', temporal_run_id='placeholder' WHERE task_id=$1`,
      [taskId]
    );
    return { userId, orgId, taskId, workflowId };
  } finally {
    c.release();
  }
}

async function startPing(
  fixture: Fixture,
  testMode?: 'failNonRetryable'
): Promise<void> {
  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
  const client = new Client({ connection });
  await client.workflow.start('pingWorkflow', {
    taskQueue: TASK_QUEUE,
    workflowId: fixture.workflowId,
    workflowIdReusePolicy: 'REJECT_DUPLICATE',
    args: [{
      taskId: fixture.taskId,
      organizationId: fixture.orgId,
      userId: fixture.userId,
      testMode: testMode === 'failNonRetryable' ? { kind: 'failNonRetryable' } : undefined,
    }],
  });
  await connection.close();
}

async function waitForTemporalTerminal(workflowId: string, timeoutMs: number): Promise<string> {
  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
  const client = new Client({ connection });
  const handle = client.workflow.getHandle(workflowId);
  const start = Date.now();
  let last = '';
  while (Date.now() - start < timeoutMs) {
    const desc = await handle.describe();
    last = desc.status.name;
    if (['COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT'].includes(last)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await connection.close();
  return last;
}

async function toCandidate(fixture: Fixture): Promise<CancellationCandidate> {
  const run = await findWorkflowRunByTaskIdAdmin(fixture.taskId);
  const task = await findTaskByIdAdmin(fixture.taskId);
  return {
    task_id: fixture.taskId,
    organization_id: fixture.orgId,
    task_status: (task?.status ?? 'RUNNING') as CancellationCandidate['task_status'],
    temporal_workflow_id: fixture.workflowId,
    workflow_run_status: (run?.status ?? 'RUNNING') as CancellationCandidate['workflow_run_status'],
  };
}

async function assertConverged(
  label: string,
  fixture: Fixture,
  expectedTerminal: 'COMPLETED' | 'FAILED' | 'CANCELLED'
): Promise<void> {
  const task = await findTaskByIdAdmin(fixture.taskId);
  const run = await findWorkflowRunByTaskIdAdmin(fixture.taskId);
  const pass = task?.status === expectedTerminal && run?.status === expectedTerminal;
  record(
    label,
    pass,
    `task=${task?.status} workflow_run=${run?.status} expected=${expectedTerminal}`
  );
}

async function main(): Promise<void> {
  console.log('[P313] lifecycle convergence validation');

  // --- Case 1: COMPLETED ---
  {
    const fx = await createFixture('completed');
    await startPing(fx);
    const t = await waitForTemporalTerminal(fx.workflowId, 30000);
    console.log('[P313] completed case temporal status:', t);
    await processStaleWorkflowCandidate(await toCandidate(fx));
    await assertConverged('C1 completed converges', fx, 'COMPLETED');
  }

  // --- Case 2: FAILED ---
  {
    const fx = await createFixture('failed');
    await startPing(fx, 'failNonRetryable');
    const t = await waitForTemporalTerminal(fx.workflowId, 30000);
    console.log('[P313] failed case temporal status:', t);
    await processStaleWorkflowCandidate(await toCandidate(fx));
    await assertConverged('C2 failed converges', fx, 'FAILED');
  }

  // --- Case 3: idempotent (repeat case 1) ---
  {
    const fx = await createFixture('idempotent');
    await startPing(fx);
    await waitForTemporalTerminal(fx.workflowId, 30000);
    await processStaleWorkflowCandidate(await toCandidate(fx));
    await processStaleWorkflowCandidate(await toCandidate(fx));
    await processStaleWorkflowCandidate(await toCandidate(fx));
    await assertConverged('C3 idempotent', fx, 'COMPLETED');
  }

  // --- Case 4: cancellation already-CANCELLED task not resurrected ---
  {
    const fx = await createFixture('cancel-preserve');
    const c = await superuserPool.connect();
    await c.query(`UPDATE app.tasks SET status='CANCELLED', cancellation_requested=TRUE WHERE id=$1`, [fx.taskId]);
    c.release();
    await startPing(fx);
    await waitForTemporalTerminal(fx.workflowId, 30000);
    await processStaleWorkflowCandidate(await toCandidate(fx));
    const task = await findTaskByIdAdmin(fx.taskId);
    const run = await findWorkflowRunByTaskIdAdmin(fx.taskId);
    // Task must remain CANCELLED (CAS RUNNING->COMPLETED won't fire);
    // workflow_run converges to whatever Temporal says (COMPLETED here).
    const pass = task?.status === 'CANCELLED';
    record('C4 cancelled task preserved', pass, `task=${task?.status} run=${run?.status}`);
  }

  console.log('');
  console.log('[P313] Results:');
  let all = true;
  for (const r of results) {
    console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}: ${r.detail}`);
    if (!r.pass) all = false;
  }
  console.log('[P313] ' + (all ? 'All tests passed' : 'FAILED'));
  if (!all) process.exit(1);
}

main().catch((e) => {
  console.error('[P313] FATAL', e);
  process.exit(1);
});
