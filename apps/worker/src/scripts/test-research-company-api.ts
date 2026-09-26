/**
 * Phase 3.9 — HTTP integration tests for POST /api/research/company.
 *
 * PREREQUISITES:
 *   - PostgreSQL running (Docker)
 *   - GoTrue/Supabase Auth running (Docker)
 *   - Next.js dev server running (port 3000)
 *   - Worker + dispatcher NOT required (this suite verifies task creation,
 *     NOT research execution)
 *
 * What this suite proves:
 *   authenticated/authorized HTTP request → durable task created with
 *   workflow_kind='research_company' → existing GET/cancel APIs remain
 *   compatible. It does NOT wait for research execution (Ollama is slow
 *   on this hardware and unrelated to API correctness).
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

interface ApiResponse {
  created?: boolean;
  task?: {
    id: string;
    status: string;
    created_by: string;
    workflow_kind?: string;
    input?: unknown;
    output?: unknown;
    [k: string]: unknown;
  };
  workflowRun?: { status: string; [k: string]: unknown };
  transitioned?: boolean;
  error?: { code: string; message: string };
}

const results: { name: string; pass: boolean; detail: string }[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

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
  const tag = `p39-${label}-${Date.now()}`;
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

async function postResearch(cookies: string | null, body: unknown): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookies) headers.Cookie = cookies;
  return fetch(`${NEXT_URL}/api/research/company`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function getWorkflowKind(taskId: string): Promise<string | null> {
  const c = await superuserPool.connect();
  try {
    const r = await c.query<{ workflow_kind: string }>(
      `SELECT workflow_kind FROM app.tasks WHERE id = $1`, [taskId]
    );
    return r.rows[0]?.workflow_kind ?? null;
  } finally {
    c.release();
  }
}

async function getInput(taskId: string): Promise<unknown> {
  const c = await superuserPool.connect();
  try {
    const r = await c.query<{ input: unknown }>(
      `SELECT input FROM app.tasks WHERE id = $1`, [taskId]
    );
    return r.rows[0]?.input ?? null;
  } finally {
    c.release();
  }
}

async function countTasksByIdempotencyKey(orgId: string, key: string): Promise<number> {
  const c = await superuserPool.connect();
  try {
    const r = await c.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM app.tasks WHERE organization_id = $1 AND idempotency_key = $2`,
      [orgId, key]
    );
    return parseInt(r.rows[0].c, 10);
  } finally {
    c.release();
  }
}

async function main(): Promise<void> {
  console.log('[P39-API] Phase 3.9 /api/research/company HTTP tests');

  const A = await createFixture('A');
  const B = await createFixture('B');
  console.log(`[P39-API] UserA=${A.userId} OrgA=${A.orgId}`);
  console.log(`[P39-API] UserB=${B.userId} OrgB=${B.orgId}`);

  try {
    const cookiesA = await login(A);
    console.log('[P39-API] UserA login OK');

    // ============================================================
    // T1: Valid request → 201, workflow_kind='research_company'
    // ============================================================
    let t1TaskId: string | null = null;
    const t1Key = `t1-${Date.now()}`;
    {
      const res = await postResearch(cookiesA, {
        organizationId: A.orgId,
        projectId: A.projectId,
        idempotencyKey: t1Key,
        companyName: 'Example Corp',
      });
      const body = (await res.json()) as ApiResponse;
      if (res.status === 201 && body.task?.id) {
        t1TaskId = body.task.id;
        const wk = await getWorkflowKind(body.task.id);
        const counts = {
          task: (await findTaskById(body.task.id, A.orgId)) ? 1 : 0,
          run: (await findWorkflowRunByTaskId(body.task.id, A.orgId)) ? 1 : 0,
          outbox: (await findOutboxByTaskId(body.task.id, A.orgId)) ? 1 : 0,
        };
        const pass =
          body.created === true &&
          body.task.status === 'CREATED' &&
          body.task.created_by === A.userId &&
          body.workflowRun?.status === 'DISPATCH_PENDING' &&
          wk === 'research_company' &&
          counts.task === 1 && counts.run === 1 && counts.outbox === 1;
        record(
          'T1 valid request',
          pass,
          `status=${res.status}, created=${body.created}, wk=${wk}, counts=${JSON.stringify(counts)}`
        );
      } else {
        record('T1 valid request', false, `status=${res.status}, body=${JSON.stringify(body).slice(0, 200)}`);
      }
    }

    // ============================================================
    // T2: Company name trimming
    // ============================================================
    {
      const key = `t2-${Date.now()}`;
      const res = await postResearch(cookiesA, {
        organizationId: A.orgId,
        projectId: null,
        idempotencyKey: key,
        companyName: '   Example Company   ',
      });
      const body = (await res.json()) as ApiResponse;
      const input = body.task?.id ? await getInput(body.task.id) : null;
      const wk = body.task?.id ? await getWorkflowKind(body.task.id) : null;
      const companyName =
        input && typeof input === 'object'
          ? (input as { companyName?: unknown }).companyName
          : null;
      const pass =
        res.status === 201 &&
        companyName === 'Example Company' &&
        wk === 'research_company';
      record('T2 company name trimmed', pass, `stored=${JSON.stringify(companyName)}, wk=${wk}`);
    }

    // ============================================================
    // T3: Empty / whitespace-only company name
    // ============================================================
    {
      const key = `t3-${Date.now()}`;
      const rEmpty = await postResearch(cookiesA, {
        organizationId: A.orgId, projectId: null, idempotencyKey: key, companyName: '',
      });
      const bEmpty = (await rEmpty.json()) as ApiResponse;
      const orphan1 = await countTasksByIdempotencyKey(A.orgId, key);

      const rWs = await postResearch(cookiesA, {
        organizationId: A.orgId, projectId: null, idempotencyKey: `${key}-ws`, companyName: '   ',
      });
      const bWs = (await rWs.json()) as ApiResponse;

      const pass =
        rEmpty.status === 400 && bEmpty.error?.code === 'VALIDATION_ERROR' &&
        rWs.status === 400 && bWs.error?.code === 'VALIDATION_ERROR' &&
        orphan1 === 0;
      record('T3 empty/whitespace rejected', pass, `empty=${bEmpty.error?.code}, ws=${bWs.error?.code}, orphan=${orphan1}`);
    }

    // ============================================================
    // T4: Oversized company name (>200 chars)
    // ============================================================
    {
      const key = `t4-${Date.now()}`;
      const long = 'x'.repeat(201);
      const res = await postResearch(cookiesA, {
        organizationId: A.orgId, projectId: null, idempotencyKey: key, companyName: long,
      });
      const body = (await res.json()) as ApiResponse;
      const orphan = await countTasksByIdempotencyKey(A.orgId, key);
      const pass = res.status === 400 && body.error?.code === 'VALIDATION_ERROR' && orphan === 0;
      record('T4 oversized name rejected', pass, `status=${res.status}, code=${body.error?.code}, orphan=${orphan}`);
    }

    // ============================================================
    // T5: Unauthenticated
    // ============================================================
    {
      const key = `t5-${Date.now()}`;
      const res = await postResearch(null, {
        organizationId: A.orgId, projectId: null, idempotencyKey: key, companyName: 'X',
      });
      const body = (await res.json()) as ApiResponse;
      const orphan = await countTasksByIdempotencyKey(A.orgId, key);
      const pass = res.status === 401 && body.error?.code === 'UNAUTHORIZED' && orphan === 0;
      record('T5 unauthenticated', pass, `status=${res.status}, code=${body.error?.code}, orphan=${orphan}`);
    }

    // ============================================================
    // T6: Non-member org
    // ============================================================
    {
      const key = `t6-${Date.now()}`;
      const res = await postResearch(cookiesA, {
        organizationId: B.orgId, projectId: null, idempotencyKey: key, companyName: 'X',
      });
      const body = (await res.json()) as ApiResponse;
      const orphan = await countTasksByIdempotencyKey(B.orgId, key);
      const pass = res.status === 403 && body.error?.code === 'FORBIDDEN' && orphan === 0;
      record('T6 non-member org', pass, `status=${res.status}, code=${body.error?.code}, orphan=${orphan}`);
    }

    // ============================================================
    // T7: Wrong-org project
    // ============================================================
    {
      const key = `t7-${Date.now()}`;
      const res = await postResearch(cookiesA, {
        organizationId: A.orgId, projectId: B.projectId, idempotencyKey: key, companyName: 'X',
      });
      const body = (await res.json()) as ApiResponse;
      const orphan = await countTasksByIdempotencyKey(A.orgId, key);
      const pass = res.status === 403 && body.error?.code === 'FORBIDDEN' && orphan === 0;
      record('T7 wrong-org project', pass, `status=${res.status}, code=${body.error?.code}, orphan=${orphan}`);
    }

    // ============================================================
    // T8: Idempotency
    // ============================================================
    if (t1TaskId) {
      const res = await postResearch(cookiesA, {
        organizationId: A.orgId,
        projectId: A.projectId,
        idempotencyKey: t1Key,
        companyName: 'Example Corp',
      });
      const body = (await res.json()) as ApiResponse;
      const sameId = body.task?.id === t1TaskId;
      const pass = res.status === 200 && body.created === false && sameId;
      record('T8 idempotency', pass, `status=${res.status}, created=${body.created}, sameId=${sameId}`);
    } else {
      record('T8 idempotency', false, 'T1 task missing');
    }

    // ============================================================
    // T9: Workflow-kind security — client cannot select workflow
    // ============================================================
    {
      // .strict() schema rejects unknown fields including workflowKind/kind
      const key1 = `t9a-${Date.now()}`;
      const r1 = await postResearch(cookiesA, {
        organizationId: A.orgId, projectId: null, idempotencyKey: key1,
        companyName: 'Example', workflowKind: 'ping',
      });
      const b1 = (await r1.json()) as ApiResponse;
      const orphan1 = await countTasksByIdempotencyKey(A.orgId, key1);

      const key2 = `t9b-${Date.now()}`;
      const r2 = await postResearch(cookiesA, {
        organizationId: A.orgId, projectId: null, idempotencyKey: key2,
        companyName: 'Example', kind: 'admin',
      });
      const b2 = (await r2.json()) as ApiResponse;
      const orphan2 = await countTasksByIdempotencyKey(A.orgId, key2);

      const pass =
        r1.status === 400 && b1.error?.code === 'VALIDATION_ERROR' && orphan1 === 0 &&
        r2.status === 400 && b2.error?.code === 'VALIDATION_ERROR' && orphan2 === 0;
      record('T9 workflow selector rejected', pass, `wk-field=${b1.error?.code}, kind-field=${b2.error?.code}`);
    }

    // ============================================================
    // T10: Existing POST /api/tasks regression → workflow_kind='ping'
    // ============================================================
    {
      const key = `t10-${Date.now()}`;
      const res = await fetch(`${NEXT_URL}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookiesA },
        body: JSON.stringify({
          organizationId: A.orgId,
          projectId: null,
          idempotencyKey: key,
          input: { message: 'regression check' },
        }),
      });
      const body = (await res.json()) as ApiResponse;
      const wk = body.task?.id ? await getWorkflowKind(body.task.id) : null;
      const pass = res.status === 201 && wk === 'ping';
      record('T10 generic /api/tasks defaults to ping', pass, `status=${res.status}, wk=${wk}`);
    }

    // ============================================================
    // T11: GET /api/tasks/:id returns research task
    // ============================================================
    if (t1TaskId) {
      const res = await fetch(
        `${NEXT_URL}/api/tasks/${t1TaskId}?organizationId=${A.orgId}`,
        { headers: { Cookie: cookiesA } }
      );
      const body = (await res.json()) as ApiResponse;
      const pass =
        res.status === 200 &&
        body.task?.id === t1TaskId &&
        body.task.workflow_kind === 'research_company';
      record('T11 GET returns research task', pass, `status=${res.status}, wk=${body.task?.workflow_kind}`);
    } else {
      record('T11 GET returns research task', false, 'T1 task missing');
    }

    // ============================================================
    // T12: Cancellation compatibility on research task
    // ============================================================
    if (t1TaskId) {
      const res = await fetch(`${NEXT_URL}/api/tasks/${t1TaskId}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookiesA },
        body: JSON.stringify({ organizationId: A.orgId }),
      });
      const body = (await res.json()) as ApiResponse;
      // Task was CREATED (not yet dispatched) → cancelled immediately → 200
      const pass =
        (res.status === 200 || res.status === 202) &&
        body.task?.status === 'CANCELLED';
      record('T12 cancel research task', pass, `status=${res.status}, taskStatus=${body.task?.status}`);
    } else {
      record('T12 cancel research task', false, 'T1 task missing');
    }

    console.log('');
    console.log('[P39-API] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('Phase 3.9 API tests FAILED');
    console.log('[P39-API] All tests passed');
  } finally {
    console.log('[P39-API] Cleanup...');
    await superuserPool.query(`DELETE FROM app.audit_events WHERE organization_id IN (SELECT id FROM app.organizations WHERE name LIKE 'p39-%')`);
    await superuserPool.query(`DELETE FROM app.organizations WHERE name LIKE 'p39-%'`);
    await superuserPool.query(`DELETE FROM auth.users WHERE email LIKE 'p39-%'`);
    await superuserPool.end();
    console.log('[P39-API] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[P39-API] FAILED:', err);
  process.exit(1);
});
