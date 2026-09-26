/**
 * Step 5.4 — Cancellation reconciler integration tests.
 */

import { Pool } from 'pg';
import type { WorkflowHandle } from '@temporalio/client';
import type { CancellationCandidate } from '@agentic/database';
import { getTemporalClient } from '../temporalClient';
import { processCancellationCandidate } from '../dispatcher/cancellationReconciler';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

interface Fixture {
  userId: string;
  orgId: string;
}

const results: { name: string; pass: boolean; detail: string }[] = [];
const workflowsToTerminate: string[] = [];

async function createFixture(): Promise<Fixture> {
  const client = await superuserPool.connect();
  try {
    const uid = (
      await client.query<{ id: string }>(
        `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
         RETURNING id`,
        [`cancel-rec-${Date.now()}@example.com`]
      )
    ).rows[0].id;

    const oid = (
      await client.query<{ id: string }>(
        `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
        [`cancel-rec-${Date.now()}`]
      )
    ).rows[0].id;

    await client.query(
      `INSERT INTO app.organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [oid, uid]
    );

    return { userId: uid, orgId: oid };
  } finally {
    client.release();
  }
}

async function startLongWorkflow(
  f: Fixture,
  label: string
): Promise<{ workflowId: string; handle: WorkflowHandle }> {
  const workflowId = `cancel-rec-${label}-${Date.now()}`;
  const client = getTemporalClient();
  const handle = await client.workflow.start('pingWorkflow', {
    taskQueue: 'default',
    workflowId,
    args: [
      {
        taskId: '00000000-0000-4000-8000-000000000000',
        organizationId: f.orgId,
        userId: f.userId,
        cancelTestSleepSeconds: 300,
      },
    ],
  });
  workflowsToTerminate.push(workflowId);
  return { workflowId, handle };
}

async function insertRunningTask(f: Fixture, workflowId: string): Promise<string> {
  const client = await superuserPool.connect();
  try {
    const taskId = (
      await client.query<{ id: string }>(
        `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, status, cancellation_requested, input)
         VALUES ($1, NULL, $2, $3, 'RUNNING', TRUE, '{}')
         RETURNING id`,
        [f.orgId, f.userId, `cancel-rec-task-${Date.now()}-${Math.random()}`]
      )
    ).rows[0].id;

    await client.query(
      `INSERT INTO app.workflow_runs (task_id, organization_id, temporal_workflow_id, status)
       VALUES ($1, $2, $3, 'RUNNING')`,
      [taskId, f.orgId, workflowId]
    );

    return taskId;
  } finally {
    client.release();
  }
}

async function insertRunningTaskWithPlaceholderWorkflow(f: Fixture): Promise<string> {
  const client = await superuserPool.connect();
  try {
    const taskId = (
      await client.query<{ id: string }>(
        `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, status, cancellation_requested, input)
         VALUES ($1, NULL, $2, $3, 'RUNNING', TRUE, '{}')
         RETURNING id`,
        [f.orgId, f.userId, `cancel-rec-task-${Date.now()}-${Math.random()}`]
      )
    ).rows[0].id;

    await client.query(
      `INSERT INTO app.workflow_runs (task_id, organization_id, temporal_workflow_id, status)
       VALUES ($1, $2, $3, 'RUNNING')`,
      [taskId, f.orgId, `placeholder-${taskId}`]
    );

    return taskId;
  } finally {
    client.release();
  }
}

async function insertRunningTaskWithFakeWorkflow(
  f: Fixture
): Promise<{ taskId: string; workflowId: string }> {
  const workflowId = `cancel-rec-nonexistent-${Date.now()}`;
  const client = await superuserPool.connect();
  try {
    const taskId = (
      await client.query<{ id: string }>(
        `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, status, cancellation_requested, input)
         VALUES ($1, NULL, $2, $3, 'RUNNING', TRUE, '{}')
         RETURNING id`,
        [f.orgId, f.userId, `cancel-rec-task-${Date.now()}-${Math.random()}`]
      )
    ).rows[0].id;

    await client.query(
      `INSERT INTO app.workflow_runs (task_id, organization_id, temporal_workflow_id, status)
       VALUES ($1, $2, $3, 'RUNNING')`,
      [taskId, f.orgId, workflowId]
    );

    return { taskId, workflowId };
  } finally {
    client.release();
  }
}

async function getTaskStatus(
  taskId: string
): Promise<{ status: string; flag: boolean } | null> {
  const r = await superuserPool.query<{
    status: string;
    cancellation_requested: boolean;
  }>(`SELECT status, cancellation_requested FROM app.tasks WHERE id = $1`, [taskId]);
  if (r.rows.length === 0) return null;
  return { status: r.rows[0].status, flag: r.rows[0].cancellation_requested };
}

async function getRunStatus(taskId: string): Promise<string | null> {
  const r = await superuserPool.query<{ status: string }>(
    `SELECT status FROM app.workflow_runs WHERE task_id = $1`,
    [taskId]
  );
  return r.rows.length === 0 ? null : r.rows[0].status;
}

async function waitForTemporalStatus(
  workflowId: string,
  expected: string,
  timeoutMs: number = 30000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const client = getTemporalClient();
  while (Date.now() < deadline) {
    try {
      const d = await client.workflow.getHandle(workflowId).describe();
      if (d.status.name === expected) return true;
    } catch {
      /* not found yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function makeCandidate(
  taskId: string,
  orgId: string,
  workflowId: string
): CancellationCandidate {
  return {
    task_id: taskId,
    organization_id: orgId,
    task_status: 'RUNNING',
    temporal_workflow_id: workflowId,
    workflow_run_status: 'RUNNING',
  };
}

async function main() {
  console.log('[CANCEL-REC] Step 5.4 cancellation reconciler tests');
  const f = await createFixture();
  console.log(`[CANCEL-REC] Fixture orgId=${f.orgId}`);

  try {
    // Test 1: RUNNING → request cancel → temporal cancelled → DB converges
    {
      console.log('[CANCEL-REC] Test 1: RUNNING → cancelled → DB');
      const { workflowId } = await startLongWorkflow(f, 't1');
      const taskId = await insertRunningTask(f, workflowId);

      const r1 = await processCancellationCandidate(makeCandidate(taskId, f.orgId, workflowId));
      const cancOk = await waitForTemporalStatus(workflowId, 'CANCELLED');
      const r2 = await processCancellationCandidate(makeCandidate(taskId, f.orgId, workflowId));
      const t1b = await getTaskStatus(taskId);
      const run1 = await getRunStatus(taskId);

      const pass =
        r1 === 'requested' &&
        cancOk &&
        r2 === 'cancelled' &&
        t1b?.status === 'CANCELLED' &&
        run1 === 'CANCELLED';
      results.push({
        name: 'T1 RUNNING → cancelled',
        pass,
        detail: `r1=${r1}, cancOk=${cancOk}, r2=${r2}, task=${t1b?.status}, run=${run1}`,
      });
    }

    // Test 2: workflow already cancelled before reconciler
    {
      console.log('[CANCEL-REC] Test 2: workflow already cancelled');
      const { workflowId, handle } = await startLongWorkflow(f, 't2');
      await handle.cancel();
      await waitForTemporalStatus(workflowId, 'CANCELLED');
      const taskId = await insertRunningTask(f, workflowId);

      const r = await processCancellationCandidate(makeCandidate(taskId, f.orgId, workflowId));
      const t = await getTaskStatus(taskId);
      const run = await getRunStatus(taskId);

      const pass = r === 'cancelled' && t?.status === 'CANCELLED' && run === 'CANCELLED';
      results.push({
        name: 'T2 already cancelled',
        pass,
        detail: `r=${r}, task=${t?.status}, run=${run}`,
      });
    }

    // Test 4: workflow completed successfully wins over late cancel
    {
      console.log('[CANCEL-REC] Test 4: workflow completed wins over cancel');
      // Create a real task first so pingWorkflow activities succeed
      const taskId = await insertRunningTaskWithPlaceholderWorkflow(f);
      const workflowId = `cancel-rec-t4-${Date.now()}`;

      // Update workflow_run with the real workflowId
      await superuserPool.query(
        `UPDATE app.workflow_runs SET temporal_workflow_id = $1 WHERE task_id = $2`,
        [workflowId, taskId]
      );

      const client = getTemporalClient();
      await client.workflow.start('pingWorkflow', {
        taskQueue: 'default',
        workflowId,
        args: [{ taskId, organizationId: f.orgId, userId: f.userId }],
      });
      workflowsToTerminate.push(workflowId);
      await waitForTemporalStatus(workflowId, 'COMPLETED');

      // Set the task to RUNNING with cancellation requested to match the race scenario
      await superuserPool.query(
        `UPDATE app.tasks SET status = 'RUNNING', cancellation_requested = TRUE WHERE id = $1`,
        [taskId]
      );

      const r = await processCancellationCandidate(makeCandidate(taskId, f.orgId, workflowId));
      const t = await getTaskStatus(taskId);
      const run = await getRunStatus(taskId);

      const pass = r === 'completed' && t?.status === 'COMPLETED' && run === 'COMPLETED';
      results.push({
        name: 'T4 completed wins over cancel',
        pass,
        detail: `r=${r}, task=${t?.status}, run=${run}`,
      });
    }

    // Test 5: workflow failed
    {
      console.log('[CANCEL-REC] Test 5: workflow failed');
      const workflowId = `cancel-rec-t5-${Date.now()}`;
      const client = getTemporalClient();
      await client.workflow.start('pingWorkflow', {
        taskQueue: 'default',
        workflowId,
        args: [
          {
            taskId: 'x',
            organizationId: f.orgId,
            userId: f.userId,
            testMode: { kind: 'failNonRetryable' },
          },
        ],
      });
      workflowsToTerminate.push(workflowId);
      await waitForTemporalStatus(workflowId, 'FAILED');
      const taskId = await insertRunningTask(f, workflowId);

      const r = await processCancellationCandidate(makeCandidate(taskId, f.orgId, workflowId));
      const t = await getTaskStatus(taskId);
      const run = await getRunStatus(taskId);

      const pass = r === 'failed' && t?.status === 'FAILED' && run === 'FAILED';
      results.push({
        name: 'T5 failed wins over cancel',
        pass,
        detail: `r=${r}, task=${t?.status}, run=${run}`,
      });
    }

    // Test 6: workflow not found — no fabricated cancellation
    {
      console.log('[CANCEL-REC] Test 6: workflow not found');
      const { taskId, workflowId } = await insertRunningTaskWithFakeWorkflow(f);

      const r = await processCancellationCandidate(makeCandidate(taskId, f.orgId, workflowId));
      const t = await getTaskStatus(taskId);
      const run = await getRunStatus(taskId);

      const pass =
        r === 'not_found' &&
        t?.status === 'RUNNING' &&
        run === 'RUNNING' &&
        t?.flag === true;
      results.push({
        name: 'T6 not found: no fabricated cancel',
        pass,
        detail: `r=${r}, task=${t?.status}, run=${run}, flag=${t?.flag}`,
      });
    }

    // Test 7: concurrent reconciliation idempotent
    {
      console.log('[CANCEL-REC] Test 7: concurrent reconciliation');
      const { workflowId, handle } = await startLongWorkflow(f, 't7');
      await handle.cancel();
      await waitForTemporalStatus(workflowId, 'CANCELLED');
      const taskId = await insertRunningTask(f, workflowId);

      const cand = makeCandidate(taskId, f.orgId, workflowId);
      const [rA, rB] = await Promise.all([
        processCancellationCandidate(cand),
        processCancellationCandidate(cand),
      ]);
      const t = await getTaskStatus(taskId);
      const run = await getRunStatus(taskId);

      const pass =
        rA === 'cancelled' &&
        rB === 'cancelled' &&
        t?.status === 'CANCELLED' &&
        run === 'CANCELLED';
      results.push({
        name: 'T7 concurrent reconciliation',
        pass,
        detail: `rA=${rA}, rB=${rB}, task=${t?.status}, run=${run}`,
      });
    }

    console.log('');
    console.log('[CANCEL-REC] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Cancellation reconciler tests FAILED');
    console.log('[CANCEL-REC] All tests passed');
  } finally {
    console.log('[CANCEL-REC] Cleanup...');
    const client = getTemporalClient();
    for (const wfId of workflowsToTerminate) {
      try {
        await client.workflow.getHandle(wfId).terminate();
      } catch {
        /* ignore */
      }
    }
    await superuserPool.query(`DELETE FROM app.audit_events WHERE organization_id IN (SELECT id FROM app.organizations WHERE name LIKE 'cancel-rec-%')`);
    await superuserPool.query(`DELETE FROM app.organizations WHERE name LIKE 'cancel-rec-%'`);
    await superuserPool.query(`DELETE FROM auth.users WHERE email LIKE 'cancel-rec-%'`);
    await superuserPool.end();
    console.log('[CANCEL-REC] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[CANCEL-REC] FAILED:', err);
  process.exit(1);
});
