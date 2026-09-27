/**
 * Step 4.2 — HTTP integration tests for GET /api/tasks/:id.
 */

import { Pool } from 'pg';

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

interface TaskGetResponse {
  task?: { id: string; status: string; organization_id: string };
  workflowRun?: { id: string; task_id: string; status: string } | null;
  error?: { code: string; message: string };
}

const results: { name: string; pass: boolean; detail: string }[] = [];

async function createAuthUser(email: string, password: string): Promise<string> {
  const res = await fetch(`${NEXT_URL}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, fullName: 'GET Test User' }),
  });
  if (!res.ok) throw new Error(`Signup failed (${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { user: { id: string } };
  return body.user.id;
}

async function createFixture(label: string): Promise<Fixture> {
  const email = `tasks-get-${label}-${Date.now()}@example.com`;
  const password = 'password123';
  const userId = await createAuthUser(email, password);
  const client = await superuserPool.connect();
  try {
    const tag = `tasks-get-${label}-${Date.now()}`;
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

async function createTaskFixture(orgId: string, userId: string, label: string): Promise<string> {
  const client = await superuserPool.connect();
  try {
    const t = await client.query<{ id: string }>(
      `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, input)
       VALUES ($1, NULL, $2, $3, $4)
       RETURNING id`,
      [orgId, userId, `get-fixture-${label}-${Date.now()}`, JSON.stringify({ source: 'get-test' })]
    );
    const taskId = t.rows[0].id;
    await client.query(
      `INSERT INTO app.workflow_runs (task_id, organization_id, temporal_workflow_id)
       VALUES ($1, $2, $3)`,
      [taskId, orgId, `task-${taskId}`]
    );
    await client.query(
      `INSERT INTO app.outbox_events (organization_id, task_id, event_type)
       VALUES ($1, $2, 'START_WORKFLOW')`,
      [orgId, taskId]
    );
    return taskId;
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

async function getTask(cookies: string | null, taskId: string, orgId?: string): Promise<Response> {
  const url = orgId
    ? `${NEXT_URL}/api/tasks/${taskId}?organizationId=${orgId}`
    : `${NEXT_URL}/api/tasks/${taskId}`;
  const headers: Record<string, string> = {};
  if (cookies) headers.Cookie = cookies;
  return fetch(url, { headers });
}

async function main() {
  console.log('[TASKS-GET] Step 4.2 HTTP integration tests');

  const A = await createFixture('A');
  const B = await createFixture('B');
  const taskA = await createTaskFixture(A.orgId, A.userId, 'A');
  const taskB = await createTaskFixture(B.orgId, B.userId, 'B');
  console.log(`[TASKS-GET] OrgA=${A.orgId} TaskA=${taskA}`);
  console.log(`[TASKS-GET] OrgB=${B.orgId} TaskB=${taskB}`);

  try {
    const cookiesA = await login(A);
    console.log('[TASKS-GET] UserA login OK');

    {
      const res = await getTask(cookiesA, taskA, A.orgId);
      const body = (await res.json()) as TaskGetResponse;
      const pass =
        res.status === 200 &&
        body.task?.id === taskA &&
        body.workflowRun !== undefined;
      results.push({
        name: 'T1 happy path',
        pass,
        detail: `status=${res.status}, taskId=${body.task?.id}, run=${body.workflowRun === null ? 'null' : 'present'}`,
      });
    }

    {
      const res = await getTask(cookiesA, taskB, A.orgId);
      const body = (await res.json()) as TaskGetResponse;
      const pass = res.status === 404 && body.error?.code === 'NOT_FOUND';
      results.push({ name: 'T2 wrong org', pass, detail: `status=${res.status}, code=${body.error?.code}` });
    }

    {
      const res = await getTask(cookiesA, taskB, B.orgId);
      const body = (await res.json()) as TaskGetResponse;
      const pass = res.status === 403 && body.error?.code === 'FORBIDDEN';
      results.push({ name: 'T3 non-member org', pass, detail: `status=${res.status}, code=${body.error?.code}` });
    }

    {
      const res = await getTask(cookiesA, taskA);
      const body = (await res.json()) as TaskGetResponse;
      const pass = res.status === 400 && body.error?.code === 'VALIDATION_ERROR';
      results.push({ name: 'T4 missing organizationId', pass, detail: `status=${res.status}, code=${body.error?.code}` });
    }

    {
      const res = await getTask(cookiesA, taskA, 'not-a-uuid');
      const body = (await res.json()) as TaskGetResponse;
      const pass = res.status === 400 && body.error?.code === 'VALIDATION_ERROR';
      results.push({ name: 'T5 invalid organizationId', pass, detail: `status=${res.status}, code=${body.error?.code}` });
    }

    {
      const res = await getTask(null, taskA, A.orgId);
      const body = (await res.json()) as TaskGetResponse;
      const pass = res.status === 401 && body.error?.code === 'UNAUTHORIZED';
      results.push({ name: 'T6 unauthenticated', pass, detail: `status=${res.status}, code=${body.error?.code}` });
    }

    {
      const unknownId = '00000000-0000-4000-8000-000000000000';
      const res = await getTask(cookiesA, unknownId, A.orgId);
      const body = (await res.json()) as TaskGetResponse;
      const pass = res.status === 404 && body.error?.code === 'NOT_FOUND';
      results.push({ name: 'T7 unknown task', pass, detail: `status=${res.status}, code=${body.error?.code}` });
    }

    {
      const res = await getTask(cookiesA, 'not-a-uuid', A.orgId);
      const body = (await res.json()) as TaskGetResponse;
      const pass = res.status === 400 && body.error?.code === 'VALIDATION_ERROR';
      results.push({ name: 'T8 invalid id', pass, detail: `status=${res.status}, code=${body.error?.code}` });
    }

    console.log('');
    console.log('[TASKS-GET] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('GET integration tests FAILED');
    console.log('[TASKS-GET] All tests passed');
  } finally {
    console.log('[TASKS-GET] Cleanup...');
    await superuserPool.query(`DELETE FROM app.audit_events WHERE organization_id IN (SELECT id FROM app.organizations WHERE name LIKE 'tasks-get-%')`);
    await superuserPool.query(`DELETE FROM app.organizations WHERE name LIKE 'tasks-get-%'`);
    await superuserPool.query(`DELETE FROM auth.users WHERE email LIKE 'tasks-get-%'`);
    await superuserPool.end();
    console.log('[TASKS-GET] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[TASKS-GET] FAILED:', err);
  process.exit(1);
});
