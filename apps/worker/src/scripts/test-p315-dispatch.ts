/**
 * Phase 3.15 — dispatch reconciliation scenarios.
 *
 * Runs against a live worker + Postgres + Temporal.
 * Pure verification: no production code is modified.
 *
 * Scenarios:
 *   A — crash after Temporal start, before DISPATCHED write
 *   B — crash before Temporal start, lease expires, safe retry
 *   C — AlreadyStarted reconciliation (workflow exists, task still QUEUED)
 *   D — cancellation requested, expired lease, no resurrection
 *   E — task terminal, stale workflow_run/outbox, converges
 */

import { Pool } from 'pg';
import { Client, Connection } from '@temporalio/client';
import {
  createTaskWithOutbox,
  findTaskByIdAdmin,
  findWorkflowRunByTaskIdAdmin,
  transitionTaskToQueued,
  dispatcherPool,
} from '@agentic/database';
import type { OutboxEvent } from '@agentic/database';
import { processOutboxEvent } from '../dispatcher';

const superuserPool = new Pool({ connectionString: process.env.DATABASE_URL_SUPERUSER });
const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TASK_QUEUE = process.env.TASK_QUEUE || 'default';
const HOLDING_QUEUE = 'p315-holding-queue-no-workers';

const results: { name: string; pass: boolean; detail: string }[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

interface Fixture { userId: string; orgId: string; taskId: string; }

async function createFixture(label: string): Promise<Fixture> {
  const c = await superuserPool.connect();
  try {
    const tag = `p315-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
      idempotencyKey: tag, input: { source: label },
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
         lease_expires_at = now() + interval '30 seconds',
         attempts = attempts + 1, updated_at = now()
     WHERE task_id = $1 AND status = 'PENDING'
     RETURNING *`, [taskId, workerId]
  );
  return r.rows[0] || null;
}

// Atomically simulate: expire the current lease and re-claim in one UPDATE.
// Avoids the PENDING window where the background dispatcher could interfere.
async function forceReclaim(taskId: string, newOwner: string): Promise<OutboxEvent | null> {
  const r = await dispatcherPool.query<OutboxEvent>(
    `UPDATE app.outbox_events
     SET status = 'DISPATCHING', lease_owner = $2,
         lease_expires_at = now() + interval '30 seconds',
         attempts = attempts + 1, updated_at = now()
     WHERE task_id = $1 AND status = 'DISPATCHING' AND lease_expires_at < now()
     RETURNING *`, [taskId, newOwner]
  );
  return r.rows[0] || null;
}

async function expireLease(taskId: string): Promise<void> {
  await dispatcherPool.query(
    `UPDATE app.outbox_events SET lease_expires_at = now() - interval '1 second' WHERE task_id = $1`,
    [taskId]
  );
}

async function startWorkflowDirect(workflowId: string, taskId: string, orgId: string, userId: string, queue: string): Promise<string> {
  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
  const client = new Client({ connection });
  const handle = await client.workflow.start('pingWorkflow', {
    taskQueue: queue,
    workflowId,
    workflowIdReusePolicy: 'REJECT_DUPLICATE',
    args: [{ taskId, organizationId: orgId, userId }],
  });
  await connection.close();
  return handle.firstExecutionRunId;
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

async function waitForTaskTerminal(taskId: string, timeoutMs = 30000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await findTaskByIdAdmin(taskId);
    if (t && (t.status === 'COMPLETED' || t.status === 'FAILED' || t.status === 'CANCELLED')) return t.status;
    await new Promise((r) => setTimeout(r, 500));
  }
  const t = await findTaskByIdAdmin(taskId);
  return t?.status || 'UNKNOWN';
}

// Wait for Phase 3.13's stale reconciler to converge workflow_runs.
// Bounded poll so the test does not hang if convergence fails.
async function waitForWrTerminal(taskId: string, timeoutMs = 25000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const wr = await findWorkflowRunByTaskIdAdmin(taskId);
    if (wr && (wr.status === 'COMPLETED' || wr.status === 'FAILED' || wr.status === 'CANCELLED')) {
      return wr.status;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const wr = await findWorkflowRunByTaskIdAdmin(taskId);
  return wr?.status || 'UNKNOWN';
}

// ============ Scenario A ============
async function scenarioA(): Promise<void> {
  console.log('[P315] Scenario A: crash after start, before DISPATCHED');
  const fx = await createFixture('A');
  const claimed = await claimSpecific(fx.taskId, 'p315-A-1');
  if (!claimed) { record('A claim', false, 'background dispatcher won the initial claim'); return; }
  await transitionTaskToQueued(fx.taskId, fx.orgId);
  const workflowId = `task-${fx.taskId}`;
  await startWorkflowDirect(workflowId, fx.taskId, fx.orgId, fx.userId, TASK_QUEUE);
  await new Promise((r) => setTimeout(r, 1500));
  // simulate crash: expire lease, DO NOT mark DISPATCHED
  await expireLease(fx.taskId);
  const reclaimed = await forceReclaim(fx.taskId, 'p315-A-2');
  if (!reclaimed) { record('A reclaim', false, 'lease not reclaimable'); return; }
  await processOutboxEvent(reclaimed, 'p315-A-2');
  await waitForTaskTerminal(fx.taskId);
  const wrStatus = await waitForWrTerminal(fx.taskId);
  const outbox = await getOutbox(fx.taskId);
  const wr = await findWorkflowRunByTaskIdAdmin(fx.taskId);
  const tstatus = await describeWorkflow(workflowId);
  const pass = outbox?.status === 'DISPATCHED' && wrStatus === 'COMPLETED' && tstatus === 'COMPLETED';
  record('A crash-after-start', pass, `outbox=${outbox?.status} wr=${wr?.status} temporal=${tstatus}`);
}

// ============ Scenario B ============
async function scenarioB(): Promise<void> {
  console.log('[P315] Scenario B: crash before start, lease expires');
  const fx = await createFixture('B');
  const claimed = await claimSpecific(fx.taskId, 'p315-B-1');
  if (!claimed) { record('B claim', false, 'background dispatcher won the initial claim'); return; }
  await transitionTaskToQueued(fx.taskId, fx.orgId);
  await expireLease(fx.taskId);
  const reclaimed = await forceReclaim(fx.taskId, 'p315-B-2');
  if (!reclaimed) { record('B reclaim', false, 'lease not reclaimable'); return; }
  await processOutboxEvent(reclaimed, 'p315-B-2');
  await waitForTaskTerminal(fx.taskId);
  const wrStatus = await waitForWrTerminal(fx.taskId);
  const outbox = await getOutbox(fx.taskId);
  const wr = await findWorkflowRunByTaskIdAdmin(fx.taskId);
  const tstatus = await describeWorkflow(`task-${fx.taskId}`);
  const pass = outbox?.status === 'DISPATCHED' && wrStatus === 'COMPLETED' && tstatus === 'COMPLETED';
  record('B crash-before-start', pass, `outbox=${outbox?.status} wr=${wr?.status} temporal=${tstatus}`);
}

// ============ Scenario C ============
async function scenarioC(): Promise<void> {
  console.log('[P315] Scenario C: AlreadyStarted reconciliation');
  const fx = await createFixture('C');
  const workflowId = `task-${fx.taskId}`;
  // Register the workflow on a queue with no workers -> task stays QUEUED
  await startWorkflowDirect(workflowId, fx.taskId, fx.orgId, fx.userId, HOLDING_QUEUE);
  const claimed = await claimSpecific(fx.taskId, 'p315-C-1');
  if (!claimed) { record('C claim', false, 'background dispatcher won the initial claim'); return; }
  await transitionTaskToQueued(fx.taskId, fx.orgId);
  await processOutboxEvent(claimed, 'p315-C-1');
  const outbox = await getOutbox(fx.taskId);
  const wr = await findWorkflowRunByTaskIdAdmin(fx.taskId);
  const tstatus = await describeWorkflow(workflowId);
  await terminateWorkflow(workflowId);
  const pass = outbox?.status === 'DISPATCHED' && wr?.status === 'RUNNING' && tstatus === 'RUNNING';
  record('C AlreadyStarted', pass, `outbox=${outbox?.status} wr=${wr?.status} temporal=${tstatus}`);
}

// ============ Scenario D ============
async function scenarioD(): Promise<void> {
  console.log('[P315] Scenario D: cancellation + expired lease');
  const fx = await createFixture('D');
  const claimed = await claimSpecific(fx.taskId, 'p315-D-1');
  if (!claimed) { record('D claim', false, 'background dispatcher won the initial claim'); return; }
  await transitionTaskToQueued(fx.taskId, fx.orgId);
  await dispatcherPool.query(`UPDATE app.tasks SET cancellation_requested = TRUE WHERE id = $1`, [fx.taskId]);
  await expireLease(fx.taskId);
  const reclaimed = await forceReclaim(fx.taskId, 'p315-D-2');
  if (!reclaimed) { record('D reclaim', false, 'lease not reclaimable'); return; }
  await processOutboxEvent(reclaimed, 'p315-D-2');
  const task = await findTaskByIdAdmin(fx.taskId);
  const outbox = await getOutbox(fx.taskId);
  const tstatus = await describeWorkflow(`task-${fx.taskId}`);
  const pass = task?.status === 'CANCELLED' && outbox?.status === 'DISPATCHED' && tstatus === null;
  record('D cancellation guard', pass, `task=${task?.status} outbox=${outbox?.status} temporal=${tstatus}`);
}

// ============ Scenario E ============
async function scenarioE(): Promise<void> {
  console.log('[P315] Scenario E: task terminal, stale workflow_run/outbox');
  const fx = await createFixture('E');
  const workflowId = `task-${fx.taskId}`;
  const claimed = await claimSpecific(fx.taskId, 'p315-E-1');
  if (!claimed) { record('E claim', false, 'background dispatcher won the initial claim'); return; }
  await transitionTaskToQueued(fx.taskId, fx.orgId);
  await processOutboxEvent(claimed, 'p315-E-1');
  await waitForTaskTerminal(fx.taskId);
  // Simulate stale: workflow_run back to RUNNING, outbox back to DISPATCHING with expired lease
  await dispatcherPool.query(`UPDATE app.workflow_runs SET status = 'RUNNING' WHERE task_id = $1`, [fx.taskId]);
  await dispatcherPool.query(
    `UPDATE app.outbox_events SET status='DISPATCHING', lease_owner='p315-E-stale', lease_expires_at = now() - interval '1 second' WHERE task_id = $1`,
    [fx.taskId]
  );
  const reclaimed = await forceReclaim(fx.taskId, 'p315-E-2');
  if (!reclaimed) { record('E reclaim', false, 'lease not reclaimable'); return; }
  await processOutboxEvent(reclaimed, 'p315-E-2');
  const task = await findTaskByIdAdmin(fx.taskId);
  const outbox = await getOutbox(fx.taskId);
  const tstatus = await describeWorkflow(workflowId);
  const pass = task?.status === 'COMPLETED' && outbox?.status === 'DISPATCHED' && tstatus === 'COMPLETED';
  record('E terminal reconciliation', pass, `task=${task?.status} outbox=${outbox?.status} temporal=${tstatus}`);
}

async function main(): Promise<void> {
  console.log('[P315] Phase 3.15 dispatch reconciliation scenarios');
  await scenarioA();
  await scenarioB();
  await scenarioC();
  await scenarioD();
  await scenarioE();
  console.log('');
  console.log('[P315] Results:');
  let all = true;
  for (const r of results) {
    console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}: ${r.detail}`);
    if (!r.pass) all = false;
  }
  await superuserPool.end();
  if (!all) { console.log('[P315] SOME SCENARIOS FAILED'); process.exit(1); }
  console.log('[P315] All scenarios passed');
}

main().catch((e) => { console.error('[P315] FATAL', e); process.exit(1); });
