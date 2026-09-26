/**
 * Step 3.2 critical race tests:
 *   3. Cancellation during dispatch preparation
 *   4. Duplicate workflow start
 *   8. Concurrent dispatchers
 *
 * PREREQUISITES:
 *   Terminal 1: worker + dispatcher running
 */

import { Pool } from 'pg';
import { getTemporalClient } from '../temporalClient';
import {
  createTaskWithOutbox,
  findTaskById,
  findWorkflowRunByTaskId,
  claimPendingEvent,
  transitionTaskToQueued,
  requestCancellation,
  dispatcherPool,
} from '@agentic/database';
import type { OutboxEvent } from '@agentic/database';
import { processOutboxEvent } from '../dispatcher';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

async function createFixture(): Promise<{ userId: string; orgId: string }> {
  const client = await superuserPool.connect();
  try {
    const u = await client.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
       RETURNING id`,
      [`races-${Date.now()}@example.com`]
    );
    const o = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [`races-${Date.now()}`]
    );
    await client.query(
      `INSERT INTO app.organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [o.rows[0].id, u.rows[0].id]
    );
    return { userId: u.rows[0].id, orgId: o.rows[0].id };
  } finally {
    client.release();
  }
}

async function getOutboxEvent(taskId: string): Promise<OutboxEvent | null> {
  const r = await dispatcherPool.query<OutboxEvent>(
    `SELECT * FROM app.outbox_events WHERE task_id = $1`,
    [taskId]
  );
  return r.rows[0] || null;
}

async function workflowExists(workflowId: string): Promise<boolean> {
  try {
    const client = getTemporalClient();
    const handle = client.workflow.getHandle(workflowId);
    await handle.describe();
    return true;
  } catch {
    return false;
  }
}

async function countWorkflowRuns(taskId: string): Promise<number> {
  const r = await dispatcherPool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM app.workflow_runs WHERE task_id = $1`,
    [taskId]
  );
  return parseInt(r.rows[0].count, 10);
}

async function claimSpecificEvent(taskId: string, workerId: string): Promise<OutboxEvent | null> {
  const r = await dispatcherPool.query<OutboxEvent>(
    `UPDATE app.outbox_events
     SET status = 'DISPATCHING',
         lease_owner = $2,
         lease_expires_at = now() + interval '30 seconds',
         attempts = attempts + 1,
         updated_at = now()
     WHERE task_id = $1 AND status = 'PENDING'
     RETURNING *`,
    [taskId, workerId]
  );
  return r.rows[0] || null;
}

async function main() {
  console.log('[RACES] Starting Step 3.2 critical race tests');
  const { userId, orgId } = await createFixture();
  console.log(`[RACES] Fixture: orgId=${orgId} userId=${userId}`);

  const results: { name: string; pass: boolean; detail: string }[] = [];
  const workflowsToTerminate: string[] = [];

  try {
    // Test 3: Cancellation during dispatch
    {
      console.log('\\n[RACES] Test 3: Cancellation during dispatch');
      const created = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `race3-${Date.now()}`, input: { source: 'test-3' },
      });
      console.log(`[RACES] Task created: ${created.task.id}`);

      const claimed = await claimSpecificEvent(created.task.id, 'race-3-A');
      if (!claimed || claimed.task_id !== created.task.id) {
        results.push({ name: '3. Cancellation during dispatch', pass: false, detail: 'claim mismatch' });
      } else {
        await transitionTaskToQueued(created.task.id, orgId);
        const cancel = await requestCancellation(created.task.id, orgId);
        console.log(`[RACES] After cancel: task=${cancel?.task.status} flag=${cancel?.task.cancellation_requested}`);

        await processOutboxEvent(claimed, 'race-3-A');

        const task = await findTaskById(created.task.id, orgId);
        const outbox = await getOutboxEvent(created.task.id);
        const hasWorkflow = await workflowExists(`task-${created.task.id}`);
        const pass = task?.status === 'CANCELLED' && outbox?.status === 'DISPATCHED' && !hasWorkflow;

        results.push({
          name: '3. Cancellation during dispatch',
          pass,
          detail: `task=${task?.status}, outbox=${outbox?.status}, workflow=${hasWorkflow}`,
        });
      }
    }

    // Test 4: Duplicate workflow start
    {
      console.log('\\n[RACES] Test 4: Duplicate workflow start');
      const created = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `race4-${Date.now()}`, input: { source: 'test-4' },
      });
      console.log(`[RACES] Task created: ${created.task.id}`);

      await transitionTaskToQueued(created.task.id, orgId);

      const client = getTemporalClient();
      const workflowId = `task-${created.task.id}`;
      workflowsToTerminate.push(workflowId);
      try {
        await client.workflow.start('pingWorkflow', {
          taskQueue: 'disabled-races-queue',
          workflowId,
          args: [{
            taskId: created.task.id, organizationId: orgId, userId,
            cancelTestSleepSeconds: 300,
          }],
        });
        console.log(`[RACES] Manual workflow started: ${workflowId}`);
      } catch (err) {
        console.log(`[RACES] Manual workflow start error: ${err}`);
      }

      const claimed = await claimSpecificEvent(created.task.id, 'race-4-A');
      if (!claimed || claimed.task_id !== created.task.id) {
        results.push({ name: '4. Duplicate workflow start', pass: false, detail: 'claim mismatch' });
      } else {
        await processOutboxEvent(claimed, 'race-4-A');

        const outbox = await getOutboxEvent(created.task.id);
        const run = await findWorkflowRunByTaskId(created.task.id, orgId);
        const hasWorkflow = await workflowExists(workflowId);
        const runCount = await countWorkflowRuns(created.task.id);

        const pass = hasWorkflow && outbox?.status === 'DISPATCHED' && runCount === 1
          && (run?.status === 'RUNNING' || run?.status === 'COMPLETED');

        results.push({
          name: '4. Duplicate workflow start',
          pass,
          detail: `outbox=${outbox?.status}, run=${run?.status}, workflow=${hasWorkflow}, runCount=${runCount}`,
        });
      }
    }

    // Test 8: Concurrent dispatchers
    {
      console.log('\\n[RACES] Test 8: Concurrent dispatchers');
      const created = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `race8-${Date.now()}`, input: { source: 'test-8' },
      });
      console.log(`[RACES] Task created: ${created.task.id}`);

      const claimResults = await Promise.all([
        claimPendingEvent('race-8-A'),
        claimPendingEvent('race-8-B'),
      ]);

      const winners = claimResults.filter((c): c is OutboxEvent => c !== null && c.task_id === created.task.id);
      console.log(`[RACES] Concurrent claims: ${winners.length} winner(s)`);

      if (winners.length !== 1) {
        results.push({ name: '8. Concurrent dispatchers', pass: false, detail: `winners=${winners.length} (expected 1)` });
      } else {
        const winningWorker = claimResults[0]?.task_id === created.task.id ? 'race-8-A' : 'race-8-B';
        await processOutboxEvent(winners[0], winningWorker);

        const deadline = Date.now() + 30000;
        let task = await findTaskById(created.task.id, orgId);
        while (Date.now() < deadline && task?.status !== 'COMPLETED' && task?.status !== 'FAILED') {
          await new Promise((r) => setTimeout(r, 500));
          task = await findTaskById(created.task.id, orgId);
        }

        const outbox = await getOutboxEvent(created.task.id);
        const run = await findWorkflowRunByTaskId(created.task.id, orgId);
        const runCount = await countWorkflowRuns(created.task.id);
        const pass = task?.status === 'COMPLETED' && outbox?.status === 'DISPATCHED' && run !== null && runCount === 1;

        results.push({
          name: '8. Concurrent dispatchers',
          pass,
          detail: `task=${task?.status}, outbox=${outbox?.status}, runCount=${runCount}`,
        });
      }
    }

    console.log('\\n[RACES] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] — ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Race tests FAILED');
    console.log('\\n[RACES] All race tests passed');
  } finally {
    for (const wfId of workflowsToTerminate) {
      try {
        const h = getTemporalClient().workflow.getHandle(wfId);
        await h.terminate();
      } catch {}
    }
    await superuserPool.query('DELETE FROM app.audit_events WHERE organization_id = $1', [orgId]);
    await dispatcherPool.query('DELETE FROM app.organizations WHERE id = $1', [orgId]);
    await superuserPool.query('DELETE FROM auth.users WHERE email LIKE $1', ['races-%']);
    await dispatcherPool.end();
    await superuserPool.end();
    console.log('[RACES] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[RACES] FAILED:', err);
  process.exit(1);
});
