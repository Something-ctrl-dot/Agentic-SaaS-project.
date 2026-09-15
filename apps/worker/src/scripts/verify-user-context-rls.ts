/**
 * Step 4.0a — user-context RLS verification.
 *
 * Proves:
 *   - userA can read own membership/org/project
 *   - userA cannot read userB's membership/org/project
 *   - checkMembership and checkProjectOwnership work via app_user role
 *
 * Uses:
 *   DATABASE_URL           (app_user)         — tenant-scoped reads
 *   DATABASE_URL_SUPERUSER (postgres)         — fixture setup only
 */

import { Pool } from 'pg';
import {
  pool,
  checkMembership,
  checkProjectOwnership,
  withUserContext,
} from '@agentic/database';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

interface Fixture {
  userId: string;
  orgId: string;
  projectId: string;
}

async function createUserOrgProject(label: string): Promise<Fixture> {
  const client = await superuserPool.connect();
  try {
    const u = await client.query<{ id: string }>(
      `INSERT INTO auth.users (id, email, aud, role, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'authenticated', 'authenticated', now(), now())
       RETURNING id`,
      [`rls-${label}-${Date.now()}@example.com`]
    );
    const userId = u.rows[0].id;

    const o = await client.query<{ id: string }>(
      `INSERT INTO app.organizations (name) VALUES ($1) RETURNING id`,
      [`rls-${label}-${Date.now()}`]
    );
    const orgId = o.rows[0].id;

    await client.query(
      `INSERT INTO app.organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [orgId, userId]
    );

    const p = await client.query<{ id: string }>(
      `INSERT INTO app.projects (organization_id, name) VALUES ($1, $2) RETURNING id`,
      [orgId, `rls-project-${label}-${Date.now()}`]
    );
    const projectId = p.rows[0].id;

    return { userId, orgId, projectId };
  } finally {
    client.release();
  }
}

async function main() {
  console.log('[RLS] Step 4.0a verification');
  const A = await createUserOrgProject('A');
  const B = await createUserOrgProject('B');
  console.log(`[RLS] UserA=${A.userId} OrgA=${A.orgId} ProjectA=${A.projectId}`);
  console.log(`[RLS] UserB=${B.userId} OrgB=${B.orgId} ProjectB=${B.projectId}`);

  const results: { name: string; pass: boolean; detail: string }[] = [];

  try {
    // Test 1: userA can see own membership
    {
      const r = await withUserContext(A.userId, (c) =>
        c.query<{ id: string }>(
          'SELECT id FROM app.organization_memberships WHERE organization_id = $1',
          [A.orgId]
        )
      );
      const pass = r.rows.length === 1;
      results.push({ name: 'UserA reads own membership', pass, detail: `rows=${r.rows.length}` });
    }

    // Test 2: userA cannot see userB membership
    {
      const r = await withUserContext(A.userId, (c) =>
        c.query<{ id: string }>(
          'SELECT id FROM app.organization_memberships WHERE organization_id = $1',
          [B.orgId]
        )
      );
      const pass = r.rows.length === 0;
      results.push({ name: 'UserA cannot read UserB membership', pass, detail: `rows=${r.rows.length}` });
    }

    // Test 3: userA can see own org
    {
      const r = await withUserContext(A.userId, (c) =>
        c.query<{ id: string }>('SELECT id FROM app.organizations WHERE id = $1', [A.orgId])
      );
      const pass = r.rows.length === 1;
      results.push({ name: 'UserA reads own org', pass, detail: `rows=${r.rows.length}` });
    }

    // Test 4: userA cannot see userB org
    {
      const r = await withUserContext(A.userId, (c) =>
        c.query<{ id: string }>('SELECT id FROM app.organizations WHERE id = $1', [B.orgId])
      );
      const pass = r.rows.length === 0;
      results.push({ name: 'UserA cannot read UserB org', pass, detail: `rows=${r.rows.length}` });
    }

    // Test 5: userA can see own project
    {
      const r = await withUserContext(A.userId, (c) =>
        c.query<{ id: string }>('SELECT id FROM app.projects WHERE id = $1', [A.projectId])
      );
      const pass = r.rows.length === 1;
      results.push({ name: 'UserA reads own project', pass, detail: `rows=${r.rows.length}` });
    }

    // Test 6: userA cannot see userB project
    {
      const r = await withUserContext(A.userId, (c) =>
        c.query<{ id: string }>('SELECT id FROM app.projects WHERE id = $1', [B.projectId])
      );
      const pass = r.rows.length === 0;
      results.push({ name: 'UserA cannot read UserB project', pass, detail: `rows=${r.rows.length}` });
    }

    // Test 7: checkMembership userA/orgA -> true
    {
      const r = await checkMembership(A.userId, A.orgId);
      const pass = r.isMember === true && r.role === 'owner';
      results.push({ name: 'checkMembership(A, orgA) = true', pass, detail: `isMember=${r.isMember}, role=${r.role}` });
    }

    // Test 8: checkMembership userA/orgB -> false
    {
      const r = await checkMembership(A.userId, B.orgId);
      const pass = r.isMember === false && r.role === null;
      results.push({ name: 'checkMembership(A, orgB) = false', pass, detail: `isMember=${r.isMember}` });
    }

    // Test 9: checkProjectOwnership userA/orgA/projA -> true
    {
      const r = await checkProjectOwnership(A.userId, A.orgId, A.projectId);
      results.push({ name: 'checkProjectOwnership(A, orgA, projA) = true', pass: r === true, detail: `result=${r}` });
    }

    // Test 10: checkProjectOwnership userA/orgA/projB -> false
    {
      const r = await checkProjectOwnership(A.userId, A.orgId, B.projectId);
      results.push({ name: 'checkProjectOwnership(A, orgA, projB) = false', pass: r === false, detail: `result=${r}` });
    }

    console.log('[RLS] Results:');
    let allPassed = true;
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.name}: ${r.detail}`);
      if (!r.pass) allPassed = false;
    }

    if (!allPassed) throw new Error('User-context RLS verification FAILED');
    console.log('[RLS] All user-context RLS tests passed');
  } finally {
    await superuserPool.query('DELETE FROM app.organizations WHERE id IN ($1, $2)', [A.orgId, B.orgId]);
    await superuserPool.query('DELETE FROM auth.users WHERE email LIKE $1', ['rls-%']);
    await pool.end();
    await superuserPool.end();
    console.log('[RLS] Cleanup done');
  }
}

main().catch((err) => {
  console.error('[RLS] FAILED:', err);
  process.exit(1);
});
