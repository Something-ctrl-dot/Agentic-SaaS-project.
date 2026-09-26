/**
 * Step 4.4 — Combined HTTP regression test.
 * Exercises POST/GET/cancel together against the running Next.js app.
 */

import { Pool } from 'pg';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

const NEXT_URL = process.env.NEXT_URL || 'http://localhost:3000';

interface Fixture {
  userId: string;
  orgId: string;
  projectId: string;
  email: string;
  password: string;
}

interface TaskResponse {
  task?: { id: string; status: string; created_by: string; output?: unknown; [k: string]: unknown };
  workflowRun?: { status: string; [k: string]: unknown } | null;
  transitioned?: boolean;
  created?: boolean;
  error?: { code: string; message: string };
}

const results: { name: string; pass: boolean; detail: string }[] = [];

async function createAuthUser(email: string, password: string): Promise<string> {
  const res = await fetch(`${NEXT_URL}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, fullName: 'Combined Test User' }),
  });
  if (!res.ok) throw new Error(`Signup failed (${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { user: { id: string } };
  return body.user.id;
}

async function createFixture(label: string): Promise<Fixture> {
  const email = `tasks-http-${label}-${Date.now()}@example.com`;
  const password = 'password123';
  const userId = await createAuthUser(email, password);
  const client = await superuserPool.connect();
  try {
    const tag = `tasks-http-${label}-${Date.now()}`;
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
    const p = await client.query<{ id: string }>(
      `INSERT INTO app.projects (organization_id, name) VALUES ($1, $2) RETURNING id`,
      [orgId, `${tag}-proj`]
    );
    return { userId, orgId, projectId: p.rows[0].id, email, password };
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

async function getTask(cookies: string, taskId: string, orgId: string): Promise<Response> {
  return fetch(`${NEXT_URL}/api/tasks/${taskId}?organizationId=${orgId}`, {
    headers: { Cookie: cookies },
  });
}

async function postCancel(cookies: string, taskId: string, orgId: string): Promise<Response> {
  return fetch(`${NEXT_URL}/api/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookies },
    body: JSON.stringify({ organizationId: orgId }),
  });
}

async function dbCounts(taskId: string) {
  const [t, r, o] = await Promise.all([
    superuserPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM app.tasks WHERE id = $1`, [taskId]),
    superuserPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM app.workflow_runs WHERE task_id = $1`, [taskId]),
    superuserPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM app.outbox_events WHERE task_id = $1`, [taskId]),
  ]);
  return {
    tasks: parseInt(t.rows[0].c, 10),
    runs: parseInt(r.rows[0].c, 10),
    outbox: parseInt(o.rows[0].c, 10),
  };
}

async function getTaskAdmin(taskId: string) {
  const r = await superuserPool.query<{ status: string; output: unknown }>(
    `SELECT status, output FROM app.tasks WHERE id = $1`,
    [taskId]
  );
  return r.rows[0] ?? null;
}

async function main() {
  console.log('[TASKS-HTTP] Step 4.4 combined regression');

  const A = await createFixture('A');
  const B = await createFixture('B');
  console.log(`[TASKS-HTTP] OrgA=${A.orgId}`);
  console.log(`[TASKS-HTTP] OrgB=${B.orgId}`);

  try {
    const cookiesA = await login(A);
    console.log('[TASKS-HTTP] UserA login OK');

    // ========== Scenario A: Full lifecycle ==========
    {
      console.log('[A] Full lifecycle');

      const key = `a-${Date.now()}`;
      const createRes = await postTask(cookiesA, {
        organizationId: A.orgId,
        projectId: A.projectId,
        idempotencyKey: key,
        input: { scenario: 'A' },
      });
      const createBody = (await createRes.json()) as TaskResponse;
      const taskId = createBody.task!.id;

      const A1Pass =
        createRes.status === 201 &&
        createBody.created === true &&
        createBody.task?.status === 'CREATED' &&
        createBody.workflowRun?.status === 'DISPATCH_PENDING' &&
        createBody.task?.created_by === A.userId;
      results.push({
        name: 'A1 POST create',
        pass: A1Pass,
        detail: `status=${createRes.status}, created=${createBody.created}, taskStatus=${createBody.task?.status}, run=${createBody.workflowRun?.status}, createdByOK=${createBody.task?.created_by === A.userId}`,
      });

      const getRes = await getTask(cookiesA, taskId, A.orgId);
      const getBody = (await getRes.json()) as TaskResponse;
      const A2Pass =
        getRes.status === 200 &&
        getBody.task?.status === 'CREATED' &&
        getBody.workflowRun?.status === 'DISPATCH_PENDING';
      results.push({
        name: 'A2 GET immediately',
        pass: A2Pass,
        detail: `status=${getRes.status}, taskStatus=${getBody.task?.status}, run=${getBody.workflowRun?.status}`,
      });

      // Wait for eventual completion
      const deadline = Date.now() + 45000;
      let task = await getTaskAdmin(taskId);
      while (Date.now() < deadline && task?.status !== 'COMPLETED' && task?.status !== 'FAILED') {
        await new Promise((r) => setTimeout(r, 1500));
        task = await getTaskAdmin(taskId);
      }
      const output = task?.output as { result?: string } | null;
      const A3Pass = task?.status === 'COMPLETED' && output?.result === 'pong';
      results.push({
        name: 'A3 dispatcher completes',
        pass: A3Pass,
        detail: `status=${task?.status}, output=${JSON.stringify(task?.output)}`,
      });

      const getRes2 = await getTask(cookiesA, taskId, A.orgId);
      const getBody2 = (await getRes2.json()) as TaskResponse;
      const A4Pass =
        getRes2.status === 200 &&
        getBody2.task?.status === 'COMPLETED' &&
        (getBody2.task?.output as { result?: string } | null)?.result === 'pong';
      results.push({
        name: 'A4 GET completed',
        pass: A4Pass,
        detail: `status=${getRes2.status}, taskStatus=${getBody2.task?.status}`,
      });
    }

    // ========== Scenario B: Cancel before dispatch ==========
    {
      console.log('[B] Cancel before dispatch');
      const key = `b-${Date.now()}`;
      const createRes = await postTask(cookiesA, {
        organizationId: A.orgId,
        idempotencyKey: key,
        input: { scenario: 'B' },
      });
      const createBody = (await createRes.json()) as TaskResponse;
      const taskId = createBody.task!.id;

      const cancelRes = await postCancel(cookiesA, taskId, A.orgId);
      const cancelBody = (await cancelRes.json()) as TaskResponse;
      const B1Pass =
        cancelRes.status === 200 &&
        cancelBody.transitioned === true &&
        cancelBody.task?.status === 'CANCELLED';
      results.push({
        name: 'B1 cancel before dispatch',
        pass: B1Pass,
        detail: `status=${cancelRes.status}, transitioned=${cancelBody.transitioned}, taskStatus=${cancelBody.task?.status}`,
      });

      const getRes = await getTask(cookiesA, taskId, A.orgId);
      const getBody = (await getRes.json()) as TaskResponse;
      const B2Pass = getRes.status === 200 && getBody.task?.status === 'CANCELLED';
      results.push({
        name: 'B2 GET cancelled',
        pass: B2Pass,
        detail: `status=${getRes.status}, taskStatus=${getBody.task?.status}`,
      });

      // Wait a bit to confirm dispatcher cannot resurrect
      await new Promise((r) => setTimeout(r, 5000));
      const final = await getTaskAdmin(taskId);
      const B3Pass = final?.status === 'CANCELLED';
      results.push({
        name: 'B3 no dispatcher resurrection',
        pass: B3Pass,
        detail: `finalStatus=${final?.status}`,
      });
    }

    // ========== Scenario C: Idempotency ==========
    {
      console.log('[C] Idempotency across endpoints');
      const key = `c-${Date.now()}`;
      const body = { organizationId: A.orgId, idempotencyKey: key, input: {} };

      const r1 = await postTask(cookiesA, body);
      const b1 = (await r1.json()) as TaskResponse;
      const r2 = await postTask(cookiesA, body);
      const b2 = (await r2.json()) as TaskResponse;

      const C1Pass =
        r1.status === 201 &&
        b1.created === true &&
        r2.status === 200 &&
        b2.created === false &&
        b1.task?.id === b2.task?.id;
      results.push({
        name: 'C1 POST idempotency',
        pass: C1Pass,
        detail: `r1Status=${r1.status}, r2Status=${r2.status}, sameId=${b1.task?.id === b2.task?.id}`,
      });

      const taskId = b1.task!.id;
      const counts = await dbCounts(taskId);
      const C2Pass = counts.tasks === 1 && counts.runs === 1 && counts.outbox === 1;
      results.push({
        name: 'C2 no duplicate rows',
        pass: C2Pass,
        detail: `counts=${JSON.stringify(counts)}`,
      });

      const c1 = await postCancel(cookiesA, taskId, A.orgId);
      const c1Body = (await c1.json()) as TaskResponse;
      const c2 = await postCancel(cookiesA, taskId, A.orgId);
      const c2Body = (await c2.json()) as TaskResponse;

      // Idempotency: second call must not change the state set by the first call
      // and must not report a transition.
      const C3Pass =
        (c1.status === 200 || c1.status === 202) &&
        (c2.status === 200 || c2.status === 202) &&
        c2Body.transitioned === false &&
        c2Body.task?.id === c1Body.task?.id &&
        c2Body.task?.status === c1Body.task?.status;
      results.push({
        name: 'C3 idempotent cancel',
        pass: C3Pass,
        detail: `c1Status=${c1.status}, c1TaskStatus=${c1Body.task?.status}, c2Status=${c2.status}, c2TaskStatus=${c2Body.task?.status}`,
      });
    }

    // ========== Scenario D: Cross-tenant denial ==========
    {
      console.log('[D] Cross-tenant denial');

      const bRes = await postTask(cookiesA, {
        organizationId: B.orgId,
        idempotencyKey: `d-${Date.now()}`,
        input: {},
      });
      const D1Pass = bRes.status === 403;
      results.push({ name: 'D1 POST foreign org', pass: D1Pass, detail: `status=${bRes.status}` });

      // Create a task in B via B's own cookies
      const cookiesB = await login(B);
      const bCreate = await postTask(cookiesB, {
        organizationId: B.orgId,
        idempotencyKey: `d2-${Date.now()}`,
        input: {},
      });
      const bTaskBody = (await bCreate.json()) as TaskResponse;
      const taskB = bTaskBody.task!.id;

      const g = await getTask(cookiesA, taskB, A.orgId);
      const D2Pass = g.status === 404;
      results.push({ name: 'D2 GET foreign task in own org', pass: D2Pass, detail: `status=${g.status}` });

      const c = await postCancel(cookiesA, taskB, A.orgId);
      const D3Pass = c.status === 404;
      results.push({ name: 'D3 cancel foreign task in own org', pass: D3Pass, detail: `status=${c.status}` });

      const c2 = await postCancel(cookiesA, taskB, B.orgId);
      const D4Pass = c2.status === 403;
      results.push({ name: 'D4 cancel using foreign org', pass: D4Pass, detail: `status=${c2.status}` });
    }

    // ========== Scenario E: Unauthenticated ==========
    {
      console.log('[E] Unauthenticated denial');

      const e1 = await fetch(`${NEXT_URL}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId: A.orgId, idempotencyKey: `e1-${Date.now()}`, input: {} }),
      });
      results.push({ name: 'E1 unauth POST', pass: e1.status === 401, detail: `status=${e1.status}` });

      const e2 = await fetch(`${NEXT_URL}/api/tasks/00000000-0000-4000-8000-000000000000?organizationId=${A.orgId}`);
      results.push({ name: 'E2 unauth GET', pass: e2.status === 401, detail: `status=${e2.status}` });

      const e3 = await fetch(`${NEXT_URL}/api/tasks/00000000-0000-4000-8000-000000000000/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId: A.orgId }),
      });
      results.push({ name: 'E3 unauth cancel', pass: e3.status === 401, detail: `status=${e3.status}` });
    }

    console.log('');
    console.log('[TASKS-HTTP] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Combined HTTP tests FAILED');
    console.log('[TASKS-HTTP] All tests passed');
  } finally {
    console.log('[TASKS-HTTP] Cleanup...');
    await superuserPool.query(`DELETE FROM app.audit_events WHERE organization_id IN (SELECT id FROM app.organizations WHERE name LIKE 'tasks-http-%')`);
    await superuserPool.query(`DELETE FROM app.organizations WHERE name LIKE 'tasks-http-%'`);
    await superuserPool.query(`DELETE FROM auth.users WHERE email LIKE 'tasks-http-%'`);
    await superuserPool.end();
    console.log('[TASKS-HTTP] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[TASKS-HTTP] FAILED:', err);
  process.exit(1);
});
