/**
 * Step 3.3 — Lease recovery + deferred error-handling tests.
 *
 * PREREQUISITES:
 *   Terminal 1: worker-only running:
 *     npx ts-node --transpile-only src/scripts/worker-only.ts
 */

import { Pool } from 'pg';
import {
  createTaskWithOutbox,
  findTaskById,
  findWorkflowRunByTaskId,
  claimPendingEvent,
  reclaimExpiredLeases,
  transitionTaskToQueued,
  dispatcherPool,
} from '@agentic/database';
import type { OutboxEvent } from '@agentic/database';
import { processOutboxEvent } from '../dispatcher';
import * as temporalClientModule from '../temporalClient';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

const results: { name: string; pass: boolean; detail: string }[] = [];

async function createFixture(): Promise<{ userId: string; orgId: string }> {
  const client = await superuserPool.connect();
  try {
    const u = await client.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
       RETURNING id`,
      [`step33-${Date.now()}@example.com`]
    );
    const o = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [`step33-${Date.now()}`]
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
  console.log('[L3.3] Starting Step 3.3 tests');
  const { userId, orgId } = await createFixture();
  console.log(`[L3.3] Fixture: orgId=${orgId} userId=${userId}`);

  try {
    // Direct test
    console.log('[L3.3] Direct: DISPATCHING+expired -> PENDING');
    {
      const created = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `direct-${Date.now()}`, input: { source: 'direct' },
      });
      const claimed = await claimPendingEvent('direct-A');
      if (!claimed || claimed.task_id !== created.task.id) {
        results.push({ name: 'Direct reclaim', pass: false, detail: 'claim mismatch' });
      } else {
        await dispatcherPool.query(
          `UPDATE app.outbox_events SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`,
          [claimed.id]
        );
        const reclaimed = await reclaimExpiredLeases();
        const wasReclaimed = reclaimed.some((e) => e.id === claimed.id);
        const post = await getOutboxEvent(created.task.id);

        const pass =
          wasReclaimed &&
          post?.status === 'PENDING' &&
          post?.attempts === 1 &&
          post?.lease_owner === null &&
          post?.lease_expires_at === null;

        results.push({
          name: 'Direct: expired DISPATCHING -> PENDING',
          pass,
          detail: `reclaimed=${wasReclaimed}, status=${post?.status}, attempts=${post?.attempts}`,
        });

        const cleanupClaim = await claimPendingEvent('cleanup-A');
        if (cleanupClaim && cleanupClaim.task_id === created.task.id) {
          await dispatcherPool.query(
            `UPDATE app.outbox_events SET status='DISPATCHED', lease_expires_at=NULL, lease_owner=NULL WHERE id=$1`,
            [cleanupClaim.id]
          );
        }
      }
    }

    // Test 5
    console.log('[L3.3] Test 5: Retryable recovery');
    {
      const created = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t5-${Date.now()}`, input: { source: 't5' },
      });
      const claimed = await claimPendingEvent('t5-A');
      if (!claimed || claimed.task_id !== created.task.id) {
        results.push({ name: '5. Retryable', pass: false, detail: 'claim mismatch' });
      } else {
        await dispatcherPool.query(
          `UPDATE app.outbox_events SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`,
          [claimed.id]
        );
        const reclaimed = await reclaimExpiredLeases();
        const reclaimedOk = reclaimed.some((e) => e.id === claimed.id);

        const claim2 = await claimPendingEvent('t5-A');
        if (!claim2 || claim2.task_id !== created.task.id) {
          results.push({ name: '5. Retryable', pass: false, detail: 'reclaim mismatch' });
        } else {
          await processOutboxEvent(claim2, 't5-A');
          const deadline = Date.now() + 30000;
          let task = await findTaskById(created.task.id, orgId);
          while (Date.now() < deadline && task?.status !== 'COMPLETED' && task?.status !== 'FAILED') {
            await new Promise((r) => setTimeout(r, 500));
            task = await findTaskById(created.task.id, orgId);
          }
          const outbox = await getOutboxEvent(created.task.id);
          const run = await findWorkflowRunByTaskId(created.task.id, orgId);
          const pass =
            reclaimedOk &&
            claim2.attempts === 2 &&
            task?.status === 'COMPLETED' &&
            outbox?.status === 'DISPATCHED';

          results.push({
            name: '5. Retryable: reclaimed->retried->succeeded',
            pass,
            detail: `attempts=${claim2.attempts}, task=${task?.status}, outbox=${outbox?.status}, run=${run?.status}`,
          });
        }
      }
    }

    // Test 6
    console.log('[L3.3] Test 6: Non-retryable');
    {
      const created = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t6-${Date.now()}`, input: { source: 't6' },
      });
      await transitionTaskToQueued(created.task.id, orgId);

      const claimed = await claimPendingEvent('t6-A');
      if (!claimed || claimed.task_id !== created.task.id) {
        results.push({ name: '6. Non-retryable', pass: false, detail: 'claim mismatch' });
      } else {
        // Monkey-patch at module property level (test-process only)
        const mod = temporalClientModule as unknown as { getTemporalClient: unknown };
        const original = mod.getTemporalClient;
        mod.getTemporalClient = () => ({
          workflow: {
            start: async () => {
              const err = new Error('invalid workflow type') as Error & { code: number };
              err.code = 3;
              throw err;
            },
          },
        });

        try {
          await processOutboxEvent(claimed, 't6-A');
        } finally {
          mod.getTemporalClient = original;
        }

        const task = await findTaskById(created.task.id, orgId);
        const outbox = await getOutboxEvent(created.task.id);
        const pass = task?.status === 'FAILED' && outbox?.status === 'FAILED';

        results.push({
          name: '6. Non-retryable: outbox=FAILED, task=FAILED',
          pass,
          detail: `task=${task?.status}, outbox=${outbox?.status}`,
        });
      }
    }

    // Test 7
    console.log('[L3.3] Test 7: Max attempts');
    {
      const created = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t7-${Date.now()}`, input: { source: 't7' },
      });
      await transitionTaskToQueued(created.task.id, orgId);

      await dispatcherPool.query(
        `UPDATE app.outbox_events SET attempts = 4 WHERE task_id = $1`,
        [created.task.id]
      );

      const claimed = await claimPendingEvent('t7-A');
      if (!claimed || claimed.task_id !== created.task.id) {
        results.push({ name: '7. Max attempts', pass: false, detail: 'claim mismatch' });
      } else {
        await processOutboxEvent(claimed, 't7-A');

        const task = await findTaskById(created.task.id, orgId);
        const outbox = await getOutboxEvent(created.task.id);

        const client = temporalClientModule.getTemporalClient();
        let workflowExists = false;
        try {
          await client.workflow.getHandle(`task-${created.task.id}`).describe();
          workflowExists = true;
        } catch { /* expected */ }

        const claim6 = await claimPendingEvent('t7-A');
        const noSixth = claim6 === null || claim6.task_id !== created.task.id;

        const pass =
          claimed.attempts === 5 &&
          outbox?.status === 'FAILED' &&
          task?.status === 'FAILED' &&
          !workflowExists &&
          noSixth;

        results.push({
          name: '7. Max attempts: FAILED, no sixth',
          pass,
          detail: `attempts=${claimed.attempts}, task=${task?.status}, outbox=${outbox?.status}, workflow=${workflowExists}, noSixth=${noSixth}`,
        });
      }
    }

    // Report
    console.log('[L3.3] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Step 3.3 tests FAILED');
    console.log('[L3.3] All tests passed');
  } finally {
    await superuserPool.query('DELETE FROM app.audit_events WHERE organization_id = $1', [orgId]);
    await dispatcherPool.query('DELETE FROM app.organizations WHERE id = $1', [orgId]);
    await superuserPool.query('DELETE FROM auth.users WHERE email LIKE $1', ['step33-%']);
    await dispatcherPool.end();
    await superuserPool.end();
    console.log('[L3.3] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[L3.3] FAILED:', err);
  process.exit(1);
});
