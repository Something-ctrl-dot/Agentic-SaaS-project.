/**
 * Step 4.3 — HTTP integration tests for POST /api/tasks/:id/cancel.
 */

import { Pool } from 'pg';
import {
  transitionTaskToQueued,
} from '@agentic/database';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

const NEXT_URL = process.env.NEXT_URL || 'http://localhost:3000';

interface Fixture {
  userId: string;
  orgId: string;
  email: string;
  password: string;
}

interface CancelResponse {
  task?: { id: string; status: string; cancellation_requested: boolean };
  transitioned?: boolean;
  error?: { code: string; message: string };
}

const results: { name: string; pass: boolean; detail: string }[] = [];

async function createAuthUser(email: string, password: string): Promise<string> {
  const res = await fetch(`${NEXT_URL}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, fullName: 'Cancel Test User' }),
  });
  if (!res.ok) throw new Error(`Signup failed (${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { user: { id: string } };
  return body.user.id;
}

async function createFixture(label: string): Promise<Fixture> {
  const email = `tasks-cancel-${label}-${Date.now()}@example.com`;
  const password = 'password123';
  const userId = await createAuthUser(email, password);
  const client = await superuserPool.connect();
  try {
    const tag = `tasks-cancel-${label}-${Date.now()}`;
    const o = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [tag]
    );
    const orgId = o.rows[0].id;
    await client.query(
      `INSERT INTO app.organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [orgId, userId]
    );
    return { userId, orgId, email, password };
  } finally {
    client.release();
  }
}

async function login(fixture: Fixture): Promise<string> {
  const res = await fetch(`${NEXT_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  });
  if (!res.ok) throw new Error(`Login failed (${res.status}): ${await res.text()}`);
  const setCookies = res.headers.getSetCookie?.() ?? [];
  if (setCookies.length === 0) throw new Error('Login did not set cookies');
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

async function postTask(cookies: string, body: unknown): Promise<Response> {
  return fetch(`${NEXT_URL}/api/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookies },
    body: JSON.stringify(body),
  });
}

async function postCancel(
  cookies: string | null,
  taskId: string,
  body: unknown
): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookies) headers.Cookie = cookies;
  return fetch(`${NEXT_URL}/api/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function getTaskAdmin(taskId: string) {
  const r = await superuserPool.query<{
    id: string;
    status: string;
    cancellation_requested: boolean;
  }>(`SELECT id, status, cancellation_requested FROM app.tasks WHERE id = $1`, [taskId]);
  return r.rows[0] ?? null;
}

async function getOutbox(taskId: string) {
  const r = await superuserPool.query<{ status: string }>(
    `SELECT status FROM app.outbox_events WHERE task_id = $1`,
    [taskId]
  );
  return r.rows[0] ?? null;
}

async function claimSpecificEvent(taskId: string, workerId: string) {
  const r = await superuserPool.query<{ id: string; status: string; task_id: string }>(
    `UPDATE app.outbox_events
     SET status = 'DISPATCHING',
         lease_owner = $2,
         lease_expires_at = now() + interval '30 seconds',
         attempts = attempts + 1,
         updated_at = now()
     WHERE task_id = $1 AND status = 'PENDING'
     RETURNING id, status, task_id`,
    [taskId, workerId]
  );
  return r.rows[0] ?? null;
}

async function main() {
  console.log('[TASKS-CANCEL] Step 4.3 HTTP integration tests');

  const A = await createFixture('A');
  const B = await createFixture('B');
  console.log(`[TASKS-CANCEL] OrgA=${A.orgId}`);
  console.log(`[TASKS-CANCEL] OrgB=${B.orgId}`);

  try {
    const cookiesA = await login(A);
    const cookiesB = await login(B);
    console.log('[TASKS-CANCEL] UserA and UserB login OK');

    // T1: CREATED cancellation
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: `cancel-t1-${Date.now()}`,
        input: {},
      });
      const body = (await res.json()) as { task: { id: string } };
      const taskId = body.task.id;

      const cancelRes = await postCancel(cookiesA, taskId, { organizationId: A.orgId });
      const cancelBody = (await cancelRes.json()) as CancelResponse;
      const task = await getTaskAdmin(taskId);
      const outbox = await getOutbox(taskId);

      const pass =
        cancelRes.status === 200 &&
        cancelBody.transitioned === true &&
        task?.status === 'CANCELLED' &&
        task?.cancellation_requested === true &&
        (outbox?.status === 'DISPATCHED' || outbox === null);
      results.push({
        name: 'T1 CREATED cancellation',
        pass,
        detail: `status=${cancelRes.status}, transitioned=${cancelBody.transitioned}, taskStatus=${task?.status}, flag=${task?.cancellation_requested}, outbox=${outbox?.status}`,
      });
    }

    // T2: QUEUED + PENDING cancellation
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: `cancel-t2-${Date.now()}`,
        input: {},
      });
      const body = (await res.json()) as { task: { id: string } };
      const taskId = body.task.id;

      await transitionTaskToQueued(taskId, A.orgId);

      const cancelRes = await postCancel(cookiesA, taskId, { organizationId: A.orgId });
      const cancelBody = (await cancelRes.json()) as CancelResponse;
      const task = await getTaskAdmin(taskId);
      const outbox = await getOutbox(taskId);

      const pass =
        cancelRes.status === 200 &&
        cancelBody.transitioned === true &&
        task?.status === 'CANCELLED' &&
        outbox?.status === 'DISPATCHED';
      results.push({
        name: 'T2 QUEUED+PENDING cancellation',
        pass,
        detail: `status=${cancelRes.status}, transitioned=${cancelBody.transitioned}, taskStatus=${task?.status}, outbox=${outbox?.status}`,
      });
    }

    // T3: RUNNING cancellation
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: `cancel-t3-${Date.now()}`,
        input: {},
      });
      const body = (await res.json()) as { task: { id: string } };
      const taskId = body.task.id;

      await superuserPool.query(
        `UPDATE app.tasks SET status='RUNNING' WHERE id = $1`,
        [taskId]
      );

      const cancelRes = await postCancel(cookiesA, taskId, { organizationId: A.orgId });
      const cancelBody = (await cancelRes.json()) as CancelResponse;
      const task = await getTaskAdmin(taskId);

      const pass =
        cancelRes.status === 202 &&
        cancelBody.transitioned === false &&
        task?.status === 'RUNNING' &&
        task?.cancellation_requested === true;
      results.push({
        name: 'T3 RUNNING cancellation',
        pass,
        detail: `status=${cancelRes.status}, transitioned=${cancelBody.transitioned}, taskStatus=${task?.status}, flag=${task?.cancellation_requested}`,
      });
    }

    // T4: QUEUED + DISPATCHING cancellation
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: `cancel-t4-${Date.now()}`,
        input: {},
      });
      const body = (await res.json()) as { task: { id: string } };
      const taskId = body.task.id;

      await transitionTaskToQueued(taskId, A.orgId);
      const claimed = await claimSpecificEvent(taskId, 'cancel-test-worker');
      if (!claimed || claimed.task_id !== taskId) {
        results.push({ name: 'T4 QUEUED+DISPATCHING', pass: false, detail: 'claim mismatch' });
      } else {
        const cancelRes = await postCancel(cookiesA, taskId, { organizationId: A.orgId });
        const cancelBody = (await cancelRes.json()) as CancelResponse;
        const task = await getTaskAdmin(taskId);

        const pass =
          cancelRes.status === 202 &&
          cancelBody.transitioned === false &&
          task?.status === 'QUEUED' &&
          task?.cancellation_requested === true;
        results.push({
          name: 'T4 QUEUED+DISPATCHING cancellation',
          pass,
          detail: `status=${cancelRes.status}, transitioned=${cancelBody.transitioned}, taskStatus=${task?.status}, flag=${task?.cancellation_requested}`,
        });
      }
    }

    // T5: Terminal task (COMPLETED)
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: `cancel-t5-${Date.now()}`,
        input: {},
      });
      const body = (await res.json()) as { task: { id: string } };
      const taskId = body.task.id;

      await superuserPool.query(
        `UPDATE app.tasks SET status='COMPLETED' WHERE id = $1`,
        [taskId]
      );

      const cancelRes = await postCancel(cookiesA, taskId, { organizationId: A.orgId });
      const cancelBody = (await cancelRes.json()) as CancelResponse;
      const task = await getTaskAdmin(taskId);

      const pass =
        cancelRes.status === 200 &&
        cancelBody.transitioned === false &&
        task?.status === 'COMPLETED';
      results.push({
        name: 'T5 terminal COMPLETED',
        pass,
        detail: `status=${cancelRes.status}, transitioned=${cancelBody.transitioned}, taskStatus=${task?.status}`,
      });
    }

    // T6a: Cross-tenant (non-member org)
    {
      const resB = await postTask(cookiesB, {
        organizationId: B.orgId,
        idempotencyKey: `cancel-t6b-${Date.now()}`,
        input: {},
      });
      const bodyB = (await resB.json()) as { task: { id: string } };
      const taskBId = bodyB.task.id;

      const cancelRes = await postCancel(cookiesA, taskBId, { organizationId: B.orgId });
      const cancelBody = (await cancelRes.json()) as CancelResponse;
      const task = await getTaskAdmin(taskBId);

      const pass =
        cancelRes.status === 403 &&
        cancelBody.error?.code === 'FORBIDDEN' &&
        task?.status === 'CREATED';
      results.push({
        name: 'T6a non-member org (403)',
        pass,
        detail: `status=${cancelRes.status}, code=${cancelBody.error?.code}, taskStatus=${task?.status}`,
      });
    }

    // T6b: Cross-org task (TaskB, OrgA)
    {
      const resB = await postTask(cookiesB, {
        organizationId: B.orgId,
        idempotencyKey: `cancel-t6b2-${Date.now()}`,
        input: {},
      });
      const bodyB = (await resB.json()) as { task: { id: string } };
      const taskBId = bodyB.task.id;

      const cancelRes = await postCancel(cookiesA, taskBId, { organizationId: A.orgId });
      const cancelBody = (await cancelRes.json()) as CancelResponse;

      const pass =
        cancelRes.status === 404 &&
        cancelBody.error?.code === 'NOT_FOUND';
      results.push({
        name: 'T6b cross-org task (404)',
        pass,
        detail: `status=${cancelRes.status}, code=${cancelBody.error?.code}`,
      });
    }

    // T7: Missing/invalid organizationId
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: `cancel-t7-${Date.now()}`,
        input: {},
      });
      const body = (await res.json()) as { task: { id: string } };
      const taskId = body.task.id;

      const cancelMissing = await postCancel(cookiesA, taskId, {});
      const cancelMissingBody = (await cancelMissing.json()) as CancelResponse;
      const cancelInvalid = await postCancel(cookiesA, taskId, { organizationId: 'not-a-uuid' });
      const cancelInvalidBody = (await cancelInvalid.json()) as CancelResponse;

      const pass =
        cancelMissing.status === 400 &&
        cancelMissingBody.error?.code === 'VALIDATION_ERROR' &&
        cancelInvalid.status === 400 &&
        cancelInvalidBody.error?.code === 'VALIDATION_ERROR';
      results.push({
        name: 'T7 validation',
        pass,
        detail: `missing=${cancelMissing.status}, invalid=${cancelInvalid.status}`,
      });
    }

    // T8: Unauthenticated
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: `cancel-t8-${Date.now()}`,
        input: {},
      });
      const body = (await res.json()) as { task: { id: string } };
      const taskId = body.task.id;

      const cancelRes = await postCancel(null, taskId, { organizationId: A.orgId });
      const cancelBody = (await cancelRes.json()) as CancelResponse;
      const task = await getTaskAdmin(taskId);

      const pass =
        cancelRes.status === 401 &&
        cancelBody.error?.code === 'UNAUTHORIZED' &&
        task?.status === 'CREATED' &&
        task?.cancellation_requested === false;
      results.push({
        name: 'T8 unauthenticated',
        pass,
        detail: `status=${cancelRes.status}, taskStatus=${task?.status}, flag=${task?.cancellation_requested}`,
      });
    }

    console.log('');
    console.log('[TASKS-CANCEL] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Cancel integration tests FAILED');
    console.log('[TASKS-CANCEL] All tests passed');
  } finally {
    console.log('[TASKS-CANCEL] Cleanup...');
    await superuserPool.query(`DELETE FROM app.audit_events WHERE organization_id IN (SELECT id FROM app.organizations WHERE name LIKE 'tasks-cancel-%')`);
    await superuserPool.query(`DELETE FROM app.organizations WHERE name LIKE 'tasks-cancel-%'`);
    await superuserPool.query(`DELETE FROM auth.users WHERE email LIKE 'tasks-cancel-%'`);
    await superuserPool.end();
    console.log('[TASKS-CANCEL] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[TASKS-CANCEL] FAILED:', err);
  process.exit(1);
});
