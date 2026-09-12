/**
 * Manual integration test for the Ping Workflow + Activities milestone.
 *
 * PREREQUISITES:
 *   - PostgreSQL running at localhost:5432 (agentic database)
 *   - Temporal server running at localhost:7233
 *   - Temporal worker running with `npm run dev --workspace=worker`
 *
 * USAGE:
 *   cd apps/worker
 *   DATABASE_URL="postgresql://postgres:postgres@localhost:5432/agentic" \
 *     TEMPORAL_ADDRESS="localhost:7233" \
 *     npx ts-node --transpile-only src/scripts/test-ping.ts
 *
 * SCENARIOS:
 *   1. Transient retry          — QUEUED -> RUNNING -> COMPLETED with pong output
 *   2. Non-retryable failure    — QUEUED -> RUNNING -> FAILED, no retries
 *   3. Retries exhausted        — 3 attempts, then FAILED
 *   4. Cancellation             — Temporal cancel, task not marked COMPLETED
 */

/**
 * Manual integration test for the Ping Workflow + Activities milestone.
 *
 * PREREQUISITES:
 *   - PostgreSQL running at localhost:5432 (agentic database)
 *   - Temporal server running at localhost:7233
 *   - Temporal worker running with `npm run dev --workspace=worker`
 *
 * USAGE:
 *   cd apps/worker
 *   DATABASE_URL="postgresql://postgres:postgres@localhost:5432/agentic" \
 *     TEMPORAL_ADDRESS="localhost:7233" \
 *     npx ts-node --transpile-only src/scripts/test-ping.ts
 *
 * SCENARIOS:
 *   1. Transient retry          — QUEUED -> RUNNING -> COMPLETED with pong output
 *   2. Non-retryable failure    — QUEUED -> RUNNING -> FAILED, no retries
 *   3. Retries exhausted        — 3 attempts, then FAILED
 *   4. Cancellation             — Temporal cancel, task not marked COMPLETED
 */

import { Client, Connection } from '@temporalio/client';
import { Pool } from 'pg';
import {
  createTask,
  findTaskById,
  transitionTaskStatus,
  pool,
} from '@agentic/database';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});
import type { PingTestMode } from '../activities/taskActivities';

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';

async function createFixture(): Promise<{ userId: string; orgId: string }> {
  const client = await superuserPool.connect();
  try {
    const userResult = await client.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
       RETURNING id`,
      [`test-suite-${Date.now()}@example.com`]
    );
    const userId = userResult.rows[0].id;

    const orgResult = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [`test-suite-${Date.now()}`]
    );
    const orgId = orgResult.rows[0].id;

    await client.query(
      `INSERT INTO app.organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [orgId, userId]
    );

    return { userId, orgId };
  } finally {
    client.release();
  }
}

async function createQueuedTask(orgId: string, userId: string, tag: string) {
  const testId = `${tag}-${Date.now()}`;
  const task = await createTask({
    organizationId: orgId,
    projectId: null,
    userId,
    idempotencyKey: testId,
    input: { source: tag },
  });
  const queued = await transitionTaskStatus(task.id, orgId, 'CREATED', 'QUEUED');
  if (!queued) throw new Error(`Failed to transition ${tag} task to QUEUED`);
  return task;
}

async function main() {
  console.log('[TEST] Starting failure/retry/cancellation suite');

  const { userId, orgId } = await createFixture();
  console.log(`[TEST] Fixture: userId=${userId} orgId=${orgId}`);

  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
  const temporalClient = new Client({ connection });

  try {
    // ============ SCENARIO 1: Transient retry ============
    {
      console.log('\n=== Scenario 1: Transient retry ===');
      const task = await createQueuedTask(orgId, userId, 'transient');
      const testMode: PingTestMode = { kind: 'failTransientOnFirstAttempt' };

      const handle = await temporalClient.workflow.start('pingWorkflow', {
        taskQueue: 'default',
        workflowId: `task-${task.id}`,
        args: [{ taskId: task.id, organizationId: orgId, userId, testMode }],
      });

      const result = await handle.result();
      const final = await findTaskById(task.id, orgId);
      console.log(`  workflow result: ${JSON.stringify(result)}`);
      console.log(`  task status: ${final?.status}`);
      console.log(`  task output: ${JSON.stringify(final?.output)}`);

      if (final?.status !== 'COMPLETED') throw new Error(`Scenario 1: expected COMPLETED, got ${final?.status}`);
      if ((final?.output as { result?: string } | null)?.result !== 'pong') throw new Error(`Scenario 1: expected output.result=pong`);
      console.log('  [PASS] Scenario 1');
    }

    // ============ SCENARIO 2: Non-retryable ============
    {
      console.log('\n=== Scenario 2: Non-retryable failure ===');
      const task = await createQueuedTask(orgId, userId, 'nonretry');
      const testMode: PingTestMode = { kind: 'failNonRetryable' };

      const handle = await temporalClient.workflow.start('pingWorkflow', {
        taskQueue: 'default',
        workflowId: `task-${task.id}`,
        args: [{ taskId: task.id, organizationId: orgId, userId, testMode }],
      });

      let workflowError: string | null = null;
      try {
        await handle.result();
      } catch (err) {
        workflowError = err instanceof Error ? err.message : String(err);
      }

      const final = await findTaskById(task.id, orgId);
      console.log(`  workflow error: ${workflowError}`);
      console.log(`  task status: ${final?.status}`);
      console.log(`  task error_message: ${final?.error_message}`);

      if (final?.status !== 'FAILED') throw new Error(`Scenario 2: expected FAILED, got ${final?.status}`);
      if (!final?.error_message?.includes('non-retryable')) throw new Error(`Scenario 2: expected error_message to include 'non-retryable'`);
      console.log('  [PASS] Scenario 2');
    }

    // ============ SCENARIO 3: Retries exhausted ============
    {
      console.log('\n=== Scenario 3: Retries exhausted (retryable) ===');
      const task = await createQueuedTask(orgId, userId, 'exhaust');
      const testMode: PingTestMode = { kind: 'failAlwaysRetryable' };

      const handle = await temporalClient.workflow.start('pingWorkflow', {
        taskQueue: 'default',
        workflowId: `task-${task.id}`,
        args: [{ taskId: task.id, organizationId: orgId, userId, testMode }],
      });

      let workflowError: string | null = null;
      try {
        await handle.result();
      } catch (err) {
        workflowError = err instanceof Error ? err.message : String(err);
      }

      const final = await findTaskById(task.id, orgId);
      console.log(`  workflow error: ${workflowError}`);
      console.log(`  task status: ${final?.status}`);
      console.log(`  task error_message: ${final?.error_message}`);

      if (final?.status !== 'FAILED') throw new Error(`Scenario 3: expected FAILED, got ${final?.status}`);
      if (!final?.error_message?.includes('always fail')) throw new Error(`Scenario 3: expected error_message to include 'always fail'`);
      console.log('  [PASS] Scenario 3');
    }

    // ============ SCENARIO 4: Cancellation ============
    {
      console.log('\n=== Scenario 4: Cancellation ===');
      const task = await createQueuedTask(orgId, userId, 'cancel');

      const handle = await temporalClient.workflow.start('pingWorkflow', {
        taskQueue: 'default',
        workflowId: `task-${task.id}`,
        args: [{
          taskId: task.id,
          organizationId: orgId,
          userId,
          cancelTestSleepSeconds: 10,
        }],
      });

      await new Promise((r) => setTimeout(r, 2000));
      await handle.cancel();

      let workflowCancelled = false;
      try {
        await handle.result();
      } catch (err) {
        workflowCancelled = true;
      }

      const final = await findTaskById(task.id, orgId);
      console.log(`  workflow cancelled: ${workflowCancelled}`);
      console.log(`  task status: ${final?.status}`);
      console.log(`  task output: ${JSON.stringify(final?.output)}`);

      if (final?.status === 'COMPLETED') throw new Error(`Scenario 4: task should NOT be COMPLETED after cancellation`);
      if ((final?.output as { result?: string } | null)?.result === 'pong') throw new Error(`Scenario 4: task should not have pong output`);
      console.log('  [PASS] Scenario 4');
    }

    console.log('\n[TEST] ✅ All scenarios passed');
  } finally {
    await connection.close();
    await pool.query('DELETE FROM app.organizations WHERE id = $1', [orgId]);
    await superuserPool.query('DELETE FROM auth.users WHERE id = $1', [userId]);
    await pool.end();
    await superuserPool.end();
    console.log('[TEST] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[TEST] ❌ FAILED:', err);
  process.exit(1);
});
