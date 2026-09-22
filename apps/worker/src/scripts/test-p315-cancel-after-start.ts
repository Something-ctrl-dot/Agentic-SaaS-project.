/**
 * Phase 3.15 Scenario F — cancel after Temporal start, before projection update.
 *
 * Simulates: dispatcher started the workflow, died before
 * updateWorkflowRunAfterStart. Temporal workflow exists, task is QUEUED or
 * RUNNING, workflow_run is DISPATCH_PENDING, outbox is DISPATCHING.
 *
 * Then: cancellation is requested via the Phase 2 path.
 *
 * Expected: task eventually CANCELLED, workflow_run leaves DISPATCH_PENDING,
 * outbox converges to a terminal dispatch state, Temporal workflow is
 * cancelled, no resurrection, no duplicate workflow.
 */

import { Pool } from 'pg';
import { Client, Connection } from '@temporalio/client';
import {
  createTaskWithOutbox,
  findTaskByIdAdmin,
  findWorkflowRunByTaskIdAdmin,
  transitionTaskToQueued,
  requestCancellation,
  dispatcherPool,
} from '@agentic/database';
import type { OutboxEvent } from '@agentic/database';

const superuserPool = new Pool({ connectionString: process.env.DATABASE_URL_SUPERUSER });
const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';

const results: { name: string; pass: boolean; detail: string }[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

interface Fixture { userId: string; orgId: string; taskId: string; }

async function createFixture(label: string): Promise<Fixture> {
  const c = await superuserPool.connect();
  try {
    const tag = `p315F-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    const t = await createTaskWithOutbox({
      organizationId: orgId, projectId: null, userId,
      idempotencyKey: tag, input: { source: 'scenario-F' },
    });
    return { userId, orgId, taskId: t.task.id };
  } finally {
    c.release();
  }
}

async function getOutbox(taskId: string): Promise<OutboxEvent | null> {
  const r = await dispatcherPool.query<OutboxEvent>(
    `SELECT * FROM app.outbox_events WHERE task_id = $1`, [taskId]
  );
  return r.rows[0] || null;
}

async function claimSpecific(taskId: string, workerId: string): Promise<OutboxEvent | null> {
  const r = await dispatcherPool.query<OutboxEvent>(
    `UPDATE app.outbox_events
     SET status = 'DISPATCHING', lease_owner = $2,
         lease_expires_at = now() + interval '5 seconds',
         attempts = attempts + 1, updated_at = now()
     WHERE task_id = $1 AND status = 'PENDING'
     RETURNING *`, [taskId, workerId]
  );
  return r.rows[0] || null;
}

async function startWorkflowHeld(workflowId: string, taskId: string, orgId: string, userId: string): Promise<void> {
  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
  const client = new Client({ connection });
  await client.workflow.start('pingWorkflow', {
    taskQueue: TASK_QUEUE,
    workflowId,
    workflowIdReusePolicy: 'REJECT_DUPLICATE',
    args: [{
      taskId,
      organizationId: orgId,
      userId,
      cancelTestSleepSeconds: 60,  // gives us time to cancel
    }],
  });
  await connection.close();
}

async function describeWorkflow(workflowId: string): Promise<string | null> {
  try {
    const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
    const client = new Client({ connection });
    const handle = client.workflow.getHandle(workflowId);
    const desc = await handle.describe();
    await connection.close();
    return desc.status.name;
  } catch { return null; }
}

async function terminateWorkflow(workflowId: string): Promise<void> {
  try {
    const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
    const client = new Client({ connection });
    const handle = client.workflow.getHandle(workflowId);
    await handle.terminate('test cleanup');
    await connection.close();
  } catch { /* ignore */ }
}

async function waitForTaskRunning(taskId: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await findTaskByIdAdmin(taskId);
    if (t?.status === 'RUNNING') return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function main(): Promise<void> {
  console.log('[P315F] Scenario F: cancel after Temporal start, before projection update');

  const fx = await createFixture('main');
  const workflowId = `task-${fx.taskId}`;

  // 1. Claim outbox manually (background dispatcher won't race us)
  const claimed = await claimSpecific(fx.taskId, 'p315F-A');
  if (!claimed) { record('F claim', false, 'background dispatcher won the initial claim'); process.exit(1); }

  // 2. Transition task to QUEUED (as the dispatcher would before starting)
  await transitionTaskToQueued(fx.taskId, fx.orgId);

  // 3. Start workflow directly — DO NOT call updateWorkflowRunAfterStart.
  //    This is the crash window: Temporal exists, but workflow_runs stays DISPATCH_PENDING.
  await startWorkflowHeld(workflowId, fx.taskId, fx.orgId, fx.userId);

  // Confirm preconditions
  const wrBefore = await findWorkflowRunByTaskIdAdmin(fx.taskId);
  const outboxBefore = await getOutbox(fx.taskId);
  const temporalBefore = await describeWorkflow(workflowId);
  console.log('[P315F] preconditions: wr=' + wrBefore?.status + ' outbox=' + outboxBefore?.status + ' temporal=' + temporalBefore);
  const precondsOk =
    wrBefore?.status === 'DISPATCH_PENDING' &&
    outboxBefore?.status === 'DISPATCHING' &&
    temporalBefore === 'RUNNING';
  record('F preconditions', precondsOk,
    'wr=' + wrBefore?.status + ' outbox=' + outboxBefore?.status + ' temporal=' + temporalBefore);

  // 4. Wait for the workflow's markTaskRunning activity to fire so this is the F2 sub-case
  const reachedRunning = await waitForTaskRunning(fx.taskId, 15000);
  console.log('[P315F] task reached RUNNING =', reachedRunning);

  // 5. Request cancellation via the Phase 2 path
  const cancelResult = await requestCancellation(fx.taskId, fx.orgId);
  console.log('[P315F] requestCancellation: task=' + cancelResult?.task.status + ' flag=' + cancelResult?.task.cancellation_requested);

  // 6. Wait for Phase 2 reconciler + lease recovery + dispatcher to converge.
  //    Phase 2 reconciler runs every ~5s.
  //    Lease (60s) may not expire in our wait window; that's fine, Phase 2 handles it.
  const convStart = Date.now();
  let task: any = null;
  let wr: any = null;
  let outboxProbe: OutboxEvent | null = null;
  while (Date.now() - convStart < 40000) {
    task = await findTaskByIdAdmin(fx.taskId);
    wr = await findWorkflowRunByTaskIdAdmin(fx.taskId);
    outboxProbe = await getOutbox(fx.taskId);
    const taskOk = task?.status === 'CANCELLED';
    const wrOk = wr?.status !== 'DISPATCH_PENDING';
    const outboxOk = outboxProbe?.status === 'DISPATCHED' || outboxProbe?.status === 'FAILED';
    if (taskOk && wrOk && outboxOk) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const outbox = await getOutbox(fx.taskId);
  const temporalFinal = await describeWorkflow(workflowId);
  const seconds = Math.round((Date.now() - convStart) / 1000);

  console.log('[P315F] final: task=' + task?.status + ' wr=' + wr?.status +
    ' outbox=' + outbox?.status + ' temporal=' + temporalFinal + ' (' + seconds + 's)');

  const taskCancelled = task?.status === 'CANCELLED';
  const wrNotPending = wr?.status !== 'DISPATCH_PENDING';
  const wrAccurate = wr?.status === 'CANCELLED';
  const outboxTerminal = outbox?.status === 'DISPATCHED' || outbox?.status === 'FAILED';
  const temporalTerminal = temporalFinal === 'CANCELLED' || temporalFinal === 'TERMINATED';

  record('F task=CANCELLED', taskCancelled, 'got=' + task?.status);
  record('F wr leaves DISPATCH_PENDING', wrNotPending, 'got=' + wr?.status);
  record('F wr accurate terminal', wrAccurate, 'got=' + wr?.status);
  record('F outbox terminal', outboxTerminal, 'got=' + outbox?.status);
  record('F temporal cancelled/terminated', temporalTerminal, 'got=' + temporalFinal);

  // Cleanup: terminate in case anything is still running
  await terminateWorkflow(workflowId);

  console.log('');
  console.log('[P315F] Results:');
  let all = true;
  for (const r of results) {
    console.log('  [' + (r.pass ? 'PASS' : 'FAIL') + '] ' + r.name + ': ' + r.detail);
    if (!r.pass) all = false;
  }
  await superuserPool.end();
  if (!all) { console.log('[P315F] SOME ASSERTIONS FAILED'); process.exit(1); }
  console.log('[P315F] All assertions passed');
}

main().catch((e) => { console.error('[P315F] FATAL', e); process.exit(1); });
