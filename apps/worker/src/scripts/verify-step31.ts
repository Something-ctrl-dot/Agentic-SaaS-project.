/**
 * Step 3.1 verification.
 * Requires:
 *   DATABASE_URL (app_user) — tenant-scoped
 *   DATABASE_URL_DISPATCHER (dispatcher_role) — BYPASSRLS
 *   DATABASE_URL_SUPERUSER (postgres) — auth.users fixture only
 */

import { Pool } from 'pg';
import {
  createTaskWithOutbox,
  transitionTaskToQueued,
  requestCancellation,
  claimPendingEvent,
  markOutboxDispatched,
  markOutboxFailed,
  reclaimExpiredLeases,
  dispatcherPool,
} from '@agentic/database';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

const results: { name: string; pass: boolean; detail: string }[] = [];

async function setup(): Promise<{ userId: string; orgId: string }> {
  const client = await superuserPool.connect();
  try {
    const u = await client.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
       RETURNING id`,
      [`step31-${Date.now()}@example.com`]
    );
    const o = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [`step31-${Date.now()}`]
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

async function main() {
  const { userId, orgId } = await setup();
  console.log(`[31] Fixture: orgId=${orgId}`);

  try {
    // 1. markOutboxDispatched correct owner
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t1-${Date.now()}`, input: {},
      });
      const claim = await claimPendingEvent('owner-A');
      if (!claim || claim.task_id !== r.task.id) {
        results.push({ name: 'Test1 setup', pass: false, detail: 'claim mismatch' });
      } else {
        const ok = await markOutboxDispatched(claim.id, 'owner-A');
        results.push({ name: '1. markOutboxDispatched correct owner', pass: ok, detail: `ok=${ok}` });
      }
    }

    // 2. markOutboxDispatched stale owner → rejected
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t2-${Date.now()}`, input: {},
      });
      const claim = await claimPendingEvent('owner-B');
      if (!claim || claim.task_id !== r.task.id) {
        results.push({ name: 'Test2 setup', pass: false, detail: 'claim mismatch' });
      } else {
        const ok = await markOutboxDispatched(claim.id, 'owner-X');
        results.push({ name: '2. stale owner rejected (dispatched)', pass: !ok, detail: `ok=${ok} (expected false)` });
        await markOutboxDispatched(claim.id, 'owner-B');
      }
    }

    // 3. markOutboxFailed correct owner
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t3-${Date.now()}`, input: {},
      });
      const claim = await claimPendingEvent('owner-C');
      if (!claim || claim.task_id !== r.task.id) {
        results.push({ name: 'Test3 setup', pass: false, detail: 'claim mismatch' });
      } else {
        const ok = await markOutboxFailed(claim.id, 'owner-C');
        results.push({ name: '3. markOutboxFailed correct owner', pass: ok, detail: `ok=${ok}` });
      }
    }

    // 4. markOutboxFailed stale owner → rejected
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t4-${Date.now()}`, input: {},
      });
      const claim = await claimPendingEvent('owner-D');
      if (!claim || claim.task_id !== r.task.id) {
        results.push({ name: 'Test4 setup', pass: false, detail: 'claim mismatch' });
      } else {
        const ok = await markOutboxFailed(claim.id, 'owner-Y');
        results.push({ name: '4. stale owner rejected (failed)', pass: !ok, detail: `ok=${ok} (expected false)` });
        await markOutboxFailed(claim.id, 'owner-D');
      }
    }

    // 5. CREATED → QUEUED
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t5-${Date.now()}`, input: {},
      });
      const result = await transitionTaskToQueued(r.task.id, orgId);
      const pass = result?.transitioned === true && result.task.status === 'QUEUED';
      results.push({ name: '5. CREATED -> QUEUED', pass, detail: `transitioned=${result?.transitioned}, status=${result?.task.status}` });
    }

    // 6. cancelled task cannot become QUEUED
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t6-${Date.now()}`, input: {},
      });
      await requestCancellation(r.task.id, orgId);
      const result = await transitionTaskToQueued(r.task.id, orgId);
      const pass = result?.transitioned === false && result.task.status === 'CANCELLED';
      results.push({ name: '6. cancelled cannot become QUEUED', pass, detail: `transitioned=${result?.transitioned}, status=${result?.task.status}` });
    }

    // 7. terminal task cannot become QUEUED
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t7-${Date.now()}`, input: {},
      });
      await transitionTaskToQueued(r.task.id, orgId);
      await requestCancellation(r.task.id, orgId);
      const result = await transitionTaskToQueued(r.task.id, orgId);
      const pass = result?.transitioned === false;
      results.push({ name: '7. terminal cannot become QUEUED', pass, detail: `transitioned=${result?.transitioned}, status=${result?.task.status}` });
    }

    // 8. attempts survive reclaim
    {
      const r = await createTaskWithOutbox({
        organizationId: orgId, projectId: null, userId,
        idempotencyKey: `t8-${Date.now()}`, input: {},
      });
      // Directly target this task's outbox event (bypass unrelated PENDING events)
      const eventRow = await dispatcherPool.query<{ id: string; attempts: number }>(
        `SELECT id, attempts FROM app.outbox_events WHERE task_id = $1`,
        [r.task.id]
      );
      if (eventRow.rows.length === 0) {
        results.push({ name: 'Test8 setup', pass: false, detail: 'no outbox event' });
      } else {
        const eventId = eventRow.rows[0].id;
        // Simulate a stale claim: DISPATCHING with expired lease, attempts=1
        await dispatcherPool.query(
          `UPDATE app.outbox_events
           SET status = 'DISPATCHING',
               lease_owner = 'owner-E',
               lease_expires_at = now() - interval '1 minute',
               attempts = 1
           WHERE id = $1`,
          [eventId]
        );

        const reclaimed = await reclaimExpiredLeases();
        const wasReclaimed = reclaimed.some((e) => e.id === eventId);
        const postReclaim = await dispatcherPool.query<{ attempts: number; status: string }>(
          `SELECT attempts, status FROM app.outbox_events WHERE id = $1`,
          [eventId]
        );
        const attempts = postReclaim.rows[0]?.attempts ?? 0;
        const status = postReclaim.rows[0]?.status ?? 'unknown';
        const pass = wasReclaimed && attempts === 1 && status === 'PENDING';
        results.push({
          name: '8. attempts survive reclaim',
          pass,
          detail: `wasReclaimed=${wasReclaimed}, attempts=${attempts}, status=${status}`,
        });
      }
    }

    // Report
    console.log('\n[31] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? '✅ PASS' : '❌ FAIL';
      console.log(`  ${mark} — ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Step 3.1 verification FAILED');
    console.log('\n[31] ✅ Step 3.1 verification PASSED');
  } finally {
    await dispatcherPool.query('DELETE FROM app.organizations WHERE id = $1', [orgId]);
    await superuserPool.query('DELETE FROM auth.users WHERE email LIKE $1', [`step31-%`]);
    await dispatcherPool.end();
    await superuserPool.end();
    console.log('[31] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[31] ❌ FAILED:', err);
  process.exit(1);
});
