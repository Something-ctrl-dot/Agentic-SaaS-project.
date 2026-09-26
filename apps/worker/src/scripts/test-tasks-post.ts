/**
 * Step 4.1 — HTTP integration tests for POST /api/tasks.
 *
 * PREREQUISITES:
 *   - PostgreSQL running (Docker)
 *   - GoTrue/Supabase Auth running (Docker, port 9999)
 *   - Next.js dev server running (port 3000)
 *   - Worker + dispatcher running (for eventual dispatch test)
 */

import { Pool } from 'pg';
import {
  findTaskById,
  findWorkflowRunByTaskId,
  findOutboxByTaskId,
} from '@agentic/database';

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

interface TaskApiResponse {
  created?: boolean;
  task?: { id: string; status: string; created_by: string; output?: unknown; [k: string]: unknown };
  workflowRun?: { status: string; [k: string]: unknown };
  error?: { code: string; message: string };
}

const results: { name: string; pass: boolean; detail: string }[] = [];

async function createAuthUser(email: string, password: string): Promise<string> {
  const res = await fetch(`${NEXT_URL}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, fullName: 'Test User' }),
  });
  if (!res.ok) throw new Error(`Signup failed (${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { user: { id: string } };
  return body.user.id;
}

async function createFixture(label: string): Promise<Fixture> {
  const tag = `tasks-post-${label}-${Date.now()}`;
  const email = `${tag}@example.com`;
  const password = 'password123';
  const userId = await createAuthUser(email, password);

  const client = await superuserPool.connect();
  try {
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
  if (setCookies.length === 0) {
    throw new Error('Login response did not include Set-Cookie headers');
  }
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

async function postTask(cookies: string, body: unknown): Promise<Response> {
  return fetch(`${NEXT_URL}/api/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookies },
    body: JSON.stringify(body),
  });
}

async function countTasksByIdempotencyKey(orgId: string, idempotencyKey: string): Promise<number> {
  const client = await superuserPool.connect();
  try {
    const r = await client.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM app.tasks WHERE organization_id = $1 AND idempotency_key = $2`,
      [orgId, idempotencyKey]
    );
    return parseInt(r.rows[0].c, 10);
  } finally {
    client.release();
  }
}

async function countArtifacts(taskId: string, orgId: string) {
  const [task, run, outbox] = await Promise.all([
    findTaskById(taskId, orgId),
    findWorkflowRunByTaskId(taskId, orgId),
    findOutboxByTaskId(taskId, orgId),
  ]);
  return { tasks: task ? 1 : 0, runs: run ? 1 : 0, outbox: outbox ? 1 : 0 };
}

async function main() {
  console.log('[TASKS-POST] Step 4.1 HTTP integration tests');

  const A = await createFixture('A');
  const B = await createFixture('B');
  console.log(`[TASKS-POST] UserA=${A.userId} OrgA=${A.orgId}`);
  console.log(`[TASKS-POST] UserB=${B.userId} OrgB=${B.orgId}`);

  try {
    const cookiesA = await login(A);
    console.log('[TASKS-POST] UserA login OK, cookies acquired');

    let happyTaskId: string | null = null;
    const happyKey = `happy-${Date.now()}`;

    // Test 1: Happy path
    {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        projectId: A.projectId,
        idempotencyKey: happyKey,
        input: { message: 'HTTP integration test' },
      });
      const body = (await res.json()) as TaskApiResponse;
      console.log(`[T1] status=${res.status} created=${body.created} taskId=${body.task?.id}`);

      if (res.status === 201 && body.task?.id) {
        happyTaskId = body.task.id;
        const counts = await countArtifacts(body.task.id, A.orgId);
        const pass =
          body.created === true &&
          body.task.status === 'CREATED' &&
          body.workflowRun?.status === 'DISPATCH_PENDING' &&
          body.task.created_by === A.userId &&
          counts.tasks === 1 &&
          counts.runs === 1 &&
          counts.outbox === 1;
        results.push({
          name: 'T1 happy path',
          pass,
          detail: `status=${res.status}, created=${body.created}, taskStatus=${body.task.status}, runStatus=${body.workflowRun?.status}, created_byOK=${body.task.created_by === A.userId}, counts=${JSON.stringify(counts)}`,
        });
      } else {
        results.push({ name: 'T1 happy path', pass: false, detail: `status=${res.status}, body=${JSON.stringify(body).slice(0, 200)}` });
      }
    }

    // Test 2: Idempotency (same request)
    if (happyTaskId) {
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        projectId: A.projectId,
        idempotencyKey: happyKey,
        input: { message: 'HTTP integration test' },
      });
      const body = (await res.json()) as TaskApiResponse;
      const counts = await countArtifacts(happyTaskId, A.orgId);
      const pass =
        res.status === 200 &&
        body.created === false &&
        body.task?.id === happyTaskId &&
        counts.tasks === 1 &&
        counts.runs === 1 &&
        counts.outbox === 1;
      results.push({
        name: 'T2 idempotency',
        pass,
        detail: `status=${res.status}, created=${body.created}, sameId=${body.task?.id === happyTaskId}, counts=${JSON.stringify(counts)}`,
      });
    }

    // Test 3: Non-member org
    {
      const key = `t3-${Date.now()}`;
      const res = await postTask(cookiesA, {
        organizationId: B.orgId,
        projectId: null,
        idempotencyKey: key,
        input: {},
      });
      const body = (await res.json()) as TaskApiResponse;
      const orphanCount = await countTasksByIdempotencyKey(B.orgId, key);
      const pass = res.status === 403 && body.error?.code === 'FORBIDDEN' && orphanCount === 0;
      results.push({
        name: 'T3 non-member org',
        pass,
        detail: `status=${res.status}, code=${body.error?.code}, orphanTasks=${orphanCount}`,
      });
    }

    // Test 4: Wrong-org project
    {
      const key = `t4-${Date.now()}`;
      const res = await postTask(cookiesA, {
        organizationId: A.orgId,
        projectId: B.projectId,
        idempotencyKey: key,
        input: {},
      });
      const body = (await res.json()) as TaskApiResponse;
      const orphanCount = await countTasksByIdempotencyKey(A.orgId, key);
      const pass = res.status === 403 && body.error?.code === 'FORBIDDEN' && orphanCount === 0;
      results.push({
        name: 'T4 wrong-org project',
        pass,
        detail: `status=${res.status}, code=${body.error?.code}, orphanTasks=${orphanCount}`,
      });
    }

    // Test 5: Validation
    {
      const r5a = await postTask(cookiesA, { idempotencyKey: 'x' });
      const b5a = (await r5a.json()) as TaskApiResponse;
      results.push({
        name: 'T5a missing organizationId',
        pass: r5a.status === 400 && b5a.error?.code === 'VALIDATION_ERROR',
        detail: `status=${r5a.status}, code=${b5a.error?.code}`,
      });

      const r5b = await postTask(cookiesA, { organizationId: 'not-a-uuid', idempotencyKey: 'x' });
      const b5b = (await r5b.json()) as TaskApiResponse;
      results.push({
        name: 'T5b invalid UUID',
        pass: r5b.status === 400 && b5b.error?.code === 'VALIDATION_ERROR',
        detail: `status=${r5b.status}, code=${b5b.error?.code}`,
      });

      const r5c = await postTask(cookiesA, { organizationId: A.orgId, idempotencyKey: '' });
      const b5c = (await r5c.json()) as TaskApiResponse;
      results.push({
        name: 'T5c empty idempotencyKey',
        pass: r5c.status === 400 && b5c.error?.code === 'VALIDATION_ERROR',
        detail: `status=${r5c.status}, code=${b5c.error?.code}`,
      });
    }

    // Test 6: Unauthenticated
    {
      const key = `t6-${Date.now()}`;
      const res = await fetch(`${NEXT_URL}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId: A.orgId, idempotencyKey: key, input: {} }),
      });
      const body = (await res.json()) as TaskApiResponse;
      const orphanCount = await countTasksByIdempotencyKey(A.orgId, key);
      const pass = res.status === 401 && body.error?.code === 'UNAUTHORIZED' && orphanCount === 0;
      results.push({
        name: 'T6 unauthenticated',
        pass,
        detail: `status=${res.status}, code=${body.error?.code}, orphanTasks=${orphanCount}`,
      });
    }

    // Optional: eventual dispatch
    if (happyTaskId) {
      console.log('[T1-dispatch] Polling for eventual completion (up to 45s)...');
      const deadline = Date.now() + 45000;
      let task = await findTaskById(happyTaskId, A.orgId);
      while (Date.now() < deadline && task?.status !== 'COMPLETED' && task?.status !== 'FAILED') {
        await new Promise((r) => setTimeout(r, 1500));
        task = await findTaskById(happyTaskId, A.orgId);
      }
      const pass =
        task?.status === 'COMPLETED' &&
        (task.output as { result?: string } | null)?.result === 'pong';
      results.push({
        name: 'T1-eventual dispatch',
        pass,
        detail: `finalStatus=${task?.status}, output=${JSON.stringify(task?.output)}`,
      });
    }

    console.log('\n[TASKS-POST] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('HTTP integration tests FAILED');
    console.log('[TASKS-POST] All tests passed');
  } finally {
    console.log('[TASKS-POST] Cleanup...');
    await superuserPool.query(`DELETE FROM app.audit_events WHERE organization_id IN (SELECT id FROM app.organizations WHERE name LIKE 'tasks-post-%')`);
    await superuserPool.query(`DELETE FROM app.organizations WHERE name LIKE 'tasks-post-%'`);
    await superuserPool.query(`DELETE FROM auth.users WHERE email LIKE 'tasks-post-%'`);
    await superuserPool.end();
    console.log('[TASKS-POST] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[TASKS-POST] FAILED:', err);
  process.exit(1);
});
