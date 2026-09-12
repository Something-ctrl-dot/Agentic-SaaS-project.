/**
 * Verifies tenant isolation is now enforced by RLS via app_user role.
 *
 * Requires:
 *   - DATABASE_URL (app_user) — tenant-scoped
 *   - DATABASE_URL_DISPATCHER (dispatcher_role) — BYPASSRLS
 */

import { Pool } from 'pg';
import { pool, dispatcherPool, findTaskById, findWorkflowRunByTaskId } from '@agentic/database';
import { createTask, createDispatchPendingWorkflowRun } from '@agentic/database';

interface Fixture {
  userId: string;
  orgId: string;
  taskId: string;
  workflowRunId: string;
  workflowId: string;
}

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

async function createFixture(label: string): Promise<Fixture> {
  const client = await superuserPool.connect();
  try {
    const userResult = await client.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
       RETURNING id`,
      [`iso-${label}-${Date.now()}@example.com`]
    );
    const userId = userResult.rows[0].id;

    const orgResult = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [`iso-${label}-${Date.now()}`]
    );
    const orgId = orgResult.rows[0].id;

    await client.query(
      `INSERT INTO app.organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [orgId, userId]
    );

    return { userId, orgId, taskId: '', workflowRunId: '', workflowId: '' };
  } finally {
    client.release();
  }
}

async function createTaskForOrg(orgId: string, userId: string, tag: string): Promise<{ taskId: string; workflowId: string }> {
  const task = await createTask({
    organizationId: orgId,
    projectId: null,
    userId,
    idempotencyKey: `${tag}-${Date.now()}`,
    input: { source: tag },
  });
  const workflowId = `task-${task.id}`;
  await createDispatchPendingWorkflowRun(task.id, orgId, workflowId);
  return { taskId: task.id, workflowId };
}

async function main() {
  console.log('[ISO] Setting up two organizations with one task each');

  const orgA = await createFixture('A');
  const orgB = await createFixture('B');

  const taskA = await createTaskForOrg(orgA.orgId, orgA.userId, 'iso-a');
  const taskB = await createTaskForOrg(orgB.orgId, orgB.userId, 'iso-b');

  console.log(`[ISO] OrgA=${orgA.orgId} TaskA=${taskA.taskId}`);
  console.log(`[ISO] OrgB=${orgB.orgId} TaskB=${taskB.taskId}`);

  const results: { name: string; pass: boolean; detail: string }[] = [];

  try {
    // ========== POSITIVE: OrgA reads its own task ==========
    {
      const result = await findTaskById(taskA.taskId, orgA.orgId);
      const pass = result?.id === taskA.taskId;
      results.push({ name: 'OrgA reads own task', pass, detail: pass ? 'OK' : `got ${result?.id || 'null'}` });
    }

    // ========== NEGATIVE: OrgA cannot read OrgB task ==========
    {
      const result = await findTaskById(taskB.taskId, orgA.orgId);
      const pass = result === null;
      results.push({ name: 'OrgA cannot read OrgB task', pass, detail: pass ? 'null (correct)' : `LEAK: got ${result?.id}` });
    }

    // ========== NEGATIVE: OrgB cannot read OrgA task ==========
    {
      const result = await findTaskById(taskA.taskId, orgB.orgId);
      const pass = result === null;
      results.push({ name: 'OrgB cannot read OrgA task', pass, detail: pass ? 'null (correct)' : `LEAK: got ${result?.id}` });
    }

    // ========== NEGATIVE: OrgA cannot read OrgB workflow_run ==========
    {
      const result = await findWorkflowRunByTaskId(taskB.taskId, orgA.orgId);
      const pass = result === null;
      results.push({ name: 'OrgA cannot read OrgB workflow_run', pass, detail: pass ? 'null (correct)' : `LEAK: got ${result?.id}` });
    }

    // ========== POSITIVE: OrgA reads its own workflow_run ==========
    {
      const result = await findWorkflowRunByTaskId(taskA.taskId, orgA.orgId);
      const pass = result?.task_id === taskA.taskId;
      results.push({ name: 'OrgA reads own workflow_run', pass, detail: pass ? 'OK' : `got ${result?.task_id || 'null'}` });
    }

    // ========== DISPATCHER: can read both tasks ==========
    {
      const query = await dispatcherPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM app.tasks WHERE id IN ($1, $2)`,
        [taskA.taskId, taskB.taskId]
      );
      const count = parseInt(query.rows[0].count, 10);
      const pass = count === 2;
      results.push({ name: 'Dispatcher reads both tasks', pass, detail: `count=${count}` });
    }

    // ========== DISPATCHER: no org context still sees all ==========
    {
      const query = await dispatcherPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM app.tasks`
      );
      const count = parseInt(query.rows[0].count, 10);
      const pass = count >= 2;
      results.push({ name: 'Dispatcher sees all tasks (BYPASSRLS)', pass, detail: `count=${count}` });
    }

    console.log('\n[ISO] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? '✅ PASS' : '❌ FAIL';
      console.log(`  ${mark} — ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) {
      throw new Error('Tenant isolation verification FAILED');
    }

    console.log('\n[ISO] ✅ Tenant isolation verified');
  } finally {
    // Cleanup via dispatcher pool
    await dispatcherPool.query('DELETE FROM app.organizations WHERE id IN ($1, $2)', [orgA.orgId, orgB.orgId]);
    await superuserPool.query('DELETE FROM auth.users WHERE id IN ($1, $2)', [orgA.userId, orgB.userId]);
    await pool.end();
    await dispatcherPool.end();
    await superuserPool.end();
    console.log('[ISO] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[ISO] ❌ FAILED:', err);
  process.exit(1);
});
