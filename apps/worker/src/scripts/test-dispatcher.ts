/**
 * Step 3.2 dispatcher integration test.
 *
 * PREREQUISITES:
 *   Terminal 1: worker + dispatcher running:
 *     npx ts-node --transpile-only src/worker.ts
 *
 * Run this in Terminal 2:
 *   npx ts-node --transpile-only src/scripts/test-dispatcher.ts
 */

import { Pool } from 'pg';
import {
  createTaskWithOutbox,
  findTaskById,
  findWorkflowRunByTaskId,
  requestCancellation,
  dispatcherPool,
} from '@agentic/database';
import type { OutboxEvent } from '@agentic/database';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

const TIMEOUT_MS = 30000;
const POLL_MS = 500;

async function waitFor<T>(
  fn: () => Promise<T | null>,
  check: (val: T) => boolean,
  label: string
): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val && check(val)) return val;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`${label}: timeout after ${TIMEOUT_MS}ms`);
}

async function createFixture(): Promise<{ userId: string; orgId: string }> {
  const client = await superuserPool.connect();
  try {
    const u = await client.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
       RETURNING id`,
      [`dispatcher-${Date.now()}@example.com`]
    );
    const o = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [`dispatcher-${Date.now()}`]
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

async function main() {
  console.log('[DISP] Starting dispatcher integration tests');
  const { userId, orgId } = await createFixture();
  console.log(`[DISP] Fixture: orgId=${orgId} userId=${userId}`);

  const results: { name: string; pass: boolean; detail: string }[] = [];

  try {
    // Test 1: Happy path
    {
      console.log('\n[DISP] Test 1: Happy path');
      const created = await createTaskWithOutbox({
        organizationId: orgId,
        projectId: null,
        userId,
        idempotencyKey: `t1-${Date.now()}`,
        input: { source: 'test-1' },
      });
      console.log(`[DISP] Task created: ${created.task.id}, status=${created.task.status}`);

      const finalTask = await waitFor(
        async () => await findTaskById(created.task.id, orgId),
        (t) => t.status === 'COMPLETED' || t.status === 'FAILED',
        'Test1 task terminal'
      );
      const run = await findWorkflowRunByTaskId(created.task.id, orgId);
      const outbox = await getOutboxEvent(created.task.id);

      // Note: workflow_run is expected to be RUNNING at this point.
      // Synchronizing it to COMPLETED/FAILED/CANCELLED when the workflow
      // finishes is handled by dispatch reconciliation (deferred to a later
      // milestone). For Step 3.2, RUNNING is the correct terminal state.
      const pass =
        finalTask.status === 'COMPLETED' &&
        (finalTask.output as { result?: string } | null)?.result === 'pong' &&
        (run?.status === 'RUNNING' || run?.status === 'COMPLETED') &&
        outbox?.status === 'DISPATCHED';

      results.push({
        name: '1. Happy path',
        pass,
        detail: `task=${finalTask.status}, output=${JSON.stringify(finalTask.output)}, run=${run?.status}, outbox=${outbox?.status}`,
      });
    }

    // Test 2: Cancellation before dispatch
    {
      console.log('\n[DISP] Test 2: Cancellation before dispatch');
      const created = await createTaskWithOutbox({
        organizationId: orgId,
        projectId: null,
        userId,
        idempotencyKey: `t2-${Date.now()}`,
        input: { source: 'test-2' },
      });
      console.log(`[DISP] Task created: ${created.task.id}, status=${created.task.status}`);

      const cancelResult = await requestCancellation(created.task.id, orgId);
      console.log(`[DISP] Cancellation: transitioned=${cancelResult?.transitioned}, status=${cancelResult?.task.status}`);

      await new Promise((r) => setTimeout(r, 5000));

      const finalTask = await findTaskById(created.task.id, orgId);
      const run = await findWorkflowRunByTaskId(created.task.id, orgId);
      const outbox = await getOutboxEvent(created.task.id);

      const pass =
        finalTask?.status === 'CANCELLED' &&
        outbox?.status === 'DISPATCHED';

      results.push({
        name: '2. Cancellation before dispatch',
        pass,
        detail: `task=${finalTask?.status}, run=${run?.status}, outbox=${outbox?.status}`,
      });
    }

    console.log('\n[DISP] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? '✅ PASS' : '❌ FAIL';
      console.log(`  ${mark} — ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Dispatcher integration tests FAILED');
    console.log('\n[DISP] ✅ All dispatcher tests passed');
  } finally {
    await superuserPool.query('DELETE FROM app.audit_events WHERE organization_id = $1', [orgId]);
    await dispatcherPool.query('DELETE FROM app.organizations WHERE id = $1', [orgId]);
    await superuserPool.query('DELETE FROM auth.users WHERE email LIKE $1', ['dispatcher-%']);
    await dispatcherPool.end();
    await superuserPool.end();
    console.log('[DISP] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[DISP] ❌ FAILED:', err);
  process.exit(1);
});
