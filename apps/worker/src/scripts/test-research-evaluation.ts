/**
 * V2-G.4 — E4: live quality harness (informational only).
 *
 * Drives real research requests through the existing HTTP API, dispatcher,
 * Temporal workflow, and activities, captures the minimum run artifact
 * available from the production task output, and evaluates it with E1.
 *
 * PREREQUISITES:
 *   - Postgres, Temporal, SearXNG, LLM provider reachable
 *   - Worker + dispatcher:  npx ts-node --transpile-only src/worker.ts
 *   - Next.js dev server:   npx next dev -p 3000
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-research-evaluation.ts
 *
 * Exit codes:
 *   0 — all live cases evaluated; all hard contracts passed
 *   1 — infrastructure unavailable, or a case failed a hard contract
 *
 * Never prints raw source text, prompts, or model responses.
 */

import { Pool } from 'pg';
import { LIVE_CASES } from './live-fixtures/evaluation-live-cases';
import type { LiveCase } from './live-fixtures/evaluation-live-cases';
import { LIVE_BASELINES } from './live-fixtures/evaluation-live-baselines';
import { evaluate, EVALUATOR_VERSION, DEFAULT_VERIFY_CONFIG, compareEvaluations } from '@agentic/ai';
import type {
  CaseDefinition,
  RunArtifact,
  EvaluationResult,
  VerifyBriefConfig,
  ComparisonResult,
} from '@agentic/ai';

const superuserPool = new Pool({
  connectionString: process.env.DATABASE_URL_SUPERUSER,
});

const NEXT_URL = process.env.NEXT_URL || 'http://localhost:3000';
const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = 10 * 60 * 1000;
const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Fixture {
  userId: string;
  orgId: string;
  projectId: string;
  email: string;
  password: string;
}

interface ApiTask {
  id: string;
  status: string;
  input?: unknown;
  output?: unknown;
  [k: string]: unknown;
}

interface WorkflowOutput {
  companyName?: string;
  brief?: unknown;
  verification?: { passed?: boolean; claimVerifications?: unknown[] };
  sourceIds?: string[];
  claims?: unknown[];
  sources?: unknown[];
}

// LiveCase type + LIVE_CASES moved to ./live-fixtures/evaluation-live-cases

interface UsageRow {
  provider: string;
  model: string;
  total_tokens: number | null;
  estimated_cost: string | null;
}

interface CaseReport {
  caseId: string;
  input: string;
  terminalStatus: string | null;
  hardContractResult: 'PASS' | 'FAIL' | 'NOT_EVALUATED';
  sourceCount: number | null;
  verificationCount: number | null;
  provider: string | null;
  model: string | null;
  tokens: number | null;
  cost: number | null;
  latencyMs: number | null;
  taskId: string | null;
  workflowRunId: string | null;
  error: string | null;
  contracts?: { name: string; pass: boolean; detail: string }[];
  signals?: { name: string; value: unknown; unit: string }[];
  evaluatorVersion?: string;
  comparison?: ComparisonResult;
  /**
   * V2-G.20: the workflow's own failure reason, captured from
   * app.tasks.error_message BEFORE fixture cleanup deletes the row.
   * Printed in the E4 CASE block for diagnostic traceability.
   */
  taskErrorMessage?: string | null;
}

// ---------------------------------------------------------------------------
// Fixture / auth (existing HTTP paths only)
// ---------------------------------------------------------------------------

async function createAuthUser(email: string, password: string): Promise<string> {
  const res = await fetch(`${NEXT_URL}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, fullName: 'E3 Runner' }),
  });
  if (!res.ok) {
    throw new Error(`INFRA signup failed (${res.status}): ${await res.text()}`);
  }
  const body = (await res.json()) as { user: { id: string } };
  return body.user.id;
}

async function createFixture(): Promise<Fixture> {
  const tag = `e4-${Date.now()}`;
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

async function login(f: Fixture): Promise<string> {
  const res = await fetch(`${NEXT_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  });
  if (!res.ok) {
    throw new Error(`INFRA login failed (${res.status}): ${await res.text()}`);
  }
  const setCookies = res.headers.getSetCookie?.() ?? [];
  if (setCookies.length === 0) {
    throw new Error('INFRA login response had no Set-Cookie');
  }
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

// ---------------------------------------------------------------------------
// Research request / polling
// ---------------------------------------------------------------------------

async function postResearch(
  cookies: string,
  fixture: Fixture,
  companyName: string,
  idempotencyKey: string
): Promise<ApiTask> {
  const res = await fetch(`${NEXT_URL}/api/research/company`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookies },
    body: JSON.stringify({
      organizationId: fixture.orgId,
      projectId: fixture.projectId,
      idempotencyKey,
      companyName,
    }),
  });
  const parsed = (await res.json().catch(() => null)) as
    | { task?: ApiTask; error?: { code?: string } }
    | null;
  if (res.status !== 201 || !parsed?.task?.id) {
    throw new Error(
      `INFRA POST /api/research/company -> ${res.status} code=${parsed?.error?.code ?? 'unknown'}`
    );
  }
  return parsed.task;
}

async function getTask(cookies: string, taskId: string, orgId: string): Promise<ApiTask | null> {
  const res = await fetch(
    `${NEXT_URL}/api/tasks/${taskId}?organizationId=${orgId}`,
    { headers: { Cookie: cookies } }
  );
  if (!res.ok) return null;
  const body = (await res.json()) as { task?: ApiTask };
  return body.task ?? null;
}

async function pollUntilTerminal(
  cookies: string,
  taskId: string,
  orgId: string
): Promise<ApiTask> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const t = await getTask(cookies, taskId, orgId);
    if (t && TERMINAL_STATUSES.has(t.status)) return t;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(
    `INFRA task ${taskId} did not reach terminal status within ${POLL_TIMEOUT_MS}ms`
  );
}

// ---------------------------------------------------------------------------
// Optional DB reads from the existing system (no new tables, no schema)
// ---------------------------------------------------------------------------

async function readWorkflowRunId(taskId: string): Promise<string | null> {
  const r = await superuserPool.query<{ id: string }>(
    `SELECT id FROM app.workflow_runs WHERE task_id = $1`,
    [taskId]
  );
  return r.rows[0]?.id ?? null;
}

async function readUsage(taskId: string): Promise<UsageRow[]> {
  const r = await superuserPool.query<UsageRow>(
    `SELECT provider, model,
            SUM(total_tokens)::int AS total_tokens,
            SUM(estimated_cost)::text AS estimated_cost
     FROM app.llm_usage
     WHERE task_id = $1
     GROUP BY provider, model`,
    [taskId]
  );
  return r.rows;
}

/**
 * V2-G.20: read the workflow's failure reason directly from app.tasks.
 * Uses the superuser pool to bypass RLS — this is diagnostic metadata,
 * not application data. Returns null if the row has no error_message.
 *
 * Called BEFORE fixture cleanup so the reason survives.
 */
async function readTaskError(taskId: string): Promise<string | null> {
  const r = await superuserPool.query<{ error_message: string | null }>(
    `SELECT error_message FROM app.tasks WHERE id = $1`,
    [taskId]
  );
  return r.rows[0]?.error_message ?? null;
}

// ---------------------------------------------------------------------------
// Verify-config alignment with the worker's activity env
// ---------------------------------------------------------------------------

function readVerifyConfig(): VerifyBriefConfig {
  const cfg: VerifyBriefConfig = { ...DEFAULT_VERIFY_CONFIG };
  const ratioRaw = process.env.VERIFY_BRIEF_MIN_SUPPORTED_RATIO;
  if (ratioRaw !== undefined && ratioRaw !== '') {
    const n = Number(ratioRaw);
    if (Number.isFinite(n)) cfg.minSupportedRatio = n;
  }
  const rejectRaw = process.env.VERIFY_BRIEF_REJECT_ON_CONTRADICTION;
  if (rejectRaw === 'true') cfg.rejectOnContradiction = true;
  else if (rejectRaw === 'false') cfg.rejectOnContradiction = false;
  return cfg;
}

// ---------------------------------------------------------------------------
// Artifact construction — smallest safe capture from production output
// ---------------------------------------------------------------------------

function buildArtifact(
  task: ApiTask,
  workflowRunId: string | null,
  orgId: string,
  provider: string | null,
  model: string | null
): { artifact: RunArtifact; sourceCount: number | null; verificationCount: number | null } {
  const output = (task.output ?? null) as WorkflowOutput | null;
  const sourceIds = output?.sourceIds;
  const verification = output?.verification;
  const claims = output?.claims;
  const sources = output?.sources;

  const artifact: RunArtifact = {
    input: task.input ?? {},
    terminalStatus: task.status,
    taskOutput: task.output,
    brief: output?.brief as RunArtifact['brief'],
    verification: verification as RunArtifact['verification'],
    verifyConfig: readVerifyConfig(),
    taskId: task.id,
    workflowRunId: workflowRunId ?? undefined,
    organizationId: orgId,
    provider: provider ?? undefined,
    model: model ?? undefined,
    claims: Array.isArray(claims) ? (claims as RunArtifact['claims']) : undefined,
    sources: Array.isArray(sources) ? (sources as RunArtifact['sources']) : undefined,
  };

  return {
    artifact,
    sourceCount: Array.isArray(sourceIds) ? sourceIds.length : null,
    verificationCount: Array.isArray(verification?.claimVerifications)
      ? (verification!.claimVerifications as unknown[]).length
      : null,
  };
}

// ---------------------------------------------------------------------------
// Live cases — 2 stable, well-documented public companies
// ---------------------------------------------------------------------------

// LIVE_CASES moved to ./live-fixtures/evaluation-live-cases

// ---------------------------------------------------------------------------
// Case runner
// ---------------------------------------------------------------------------

async function runCase(
  cookies: string,
  fixture: Fixture,
  liveCase: LiveCase
): Promise<CaseReport> {
  const baseReport: CaseReport = {
    caseId: liveCase.caseDef.caseId,
    input: liveCase.companyName,
    terminalStatus: null,
    hardContractResult: 'NOT_EVALUATED',
    sourceCount: null,
    verificationCount: null,
    provider: null,
    model: null,
    tokens: null,
    cost: null,
    latencyMs: null,
    taskId: null,
    workflowRunId: null,
    error: null,
  };

  const t0 = Date.now();

  let created: ApiTask;
  try {
    created = await postResearch(
      cookies,
      fixture,
      liveCase.companyName,
      `e4-${liveCase.caseDef.caseId}-${Date.now()}`
    );
  } catch (err) {
    return { ...baseReport, error: err instanceof Error ? err.message : String(err) };
  }

  baseReport.taskId = created.id;

  let terminal: ApiTask;
  try {
    terminal = await pollUntilTerminal(cookies, created.id, fixture.orgId);
  } catch (err) {
    // V2-G.20: capture the workflow's own error before cleanup.
    try {
      baseReport.taskErrorMessage = await readTaskError(created.id);
    } catch {
      baseReport.taskErrorMessage = null;
    }
    return {
      ...baseReport,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  baseReport.latencyMs = Date.now() - t0;
  baseReport.terminalStatus = terminal.status;
  baseReport.workflowRunId = await readWorkflowRunId(terminal.id);

  // V2-G.20: capture the workflow's own error before cleanup deletes the row.
  if (terminal.status === 'FAILED') {
    try {
      baseReport.taskErrorMessage = await readTaskError(terminal.id);
    } catch {
      // Diagnostic only; never let error capture break the run.
      baseReport.taskErrorMessage = null;
    }
  }

  const usage = await readUsage(terminal.id);
  if (usage.length > 0) {
    baseReport.provider = usage.map((u) => u.provider).join(',');
    baseReport.model = usage.map((u) => u.model).join(',');
    let tokens = 0;
    let cost = 0;
    for (const u of usage) {
      if (typeof u.total_tokens === 'number') tokens += u.total_tokens;
      if (u.estimated_cost) cost += Number(u.estimated_cost);
    }
    baseReport.tokens = tokens;
    baseReport.cost = cost;
  }

  const { artifact, sourceCount, verificationCount } = buildArtifact(
    terminal,
    baseReport.workflowRunId,
    fixture.orgId,
    baseReport.provider,
    baseReport.model
  );

  // E4: tag the artifact as a live-mode capture
  artifact.mode = 'live';
  artifact.caseId = liveCase.caseDef.caseId;
  artifact.caseVersion = liveCase.caseDef.caseVersion;
  artifact.timestamp = new Date().toISOString();

  baseReport.sourceCount = sourceCount;
  baseReport.verificationCount = verificationCount;

  let result: EvaluationResult;
  try {
    result = evaluate(liveCase.caseDef, artifact);
  } catch (err) {
    return {
      ...baseReport,
      error: `EVAL_ERROR: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // V2-G.6: informational comparison against static live baseline.
  // Default signal direction is 'neutral' so live signal movement is
  // reported as informational only — never as a soft regression or an
  // improvement — unless a per-case override explicitly says otherwise.
  const baseline = LIVE_BASELINES[liveCase.caseDef.caseId];
  if (baseline) {
    baseReport.comparison = compareEvaluations(baseline, result, {
      signalDirection: 'neutral',
    });
  } else {
    console.log(
      '[E4] no baseline for case ' + liveCase.caseDef.caseId + '; comparison skipped'
    );
  }

  baseReport.hardContractResult = result.overallHardPass ? 'PASS' : 'FAIL';
  baseReport.contracts = result.hardContractResults;
  baseReport.signals = result.signalResults.map((s) => ({
    name: s.name,
    value: s.value,
    unit: s.unit,
  }));
  baseReport.evaluatorVersion = result.evaluatorVersion;

  return baseReport;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function printReport(r: CaseReport): void {
  console.log('');
  console.log('E4 CASE ' + r.caseId);
  console.log('  input:              ' + r.input);
  console.log('  task_id:            ' + (r.taskId ?? '(none)'));
  console.log('  workflow_run_id:    ' + (r.workflowRunId ?? '(none)'));
  console.log('  terminal_status:    ' + (r.terminalStatus ?? '(none)'));
  console.log('  hard_contracts:     ' + r.hardContractResult);
  console.log('  source_count:       ' + (r.sourceCount ?? '(n/a)'));
  console.log('  verification_count: ' + (r.verificationCount ?? '(n/a)'));
  console.log('  provider:           ' + (r.provider ?? '(none)'));
  console.log('  model:              ' + (r.model ?? '(none)'));
  console.log('  tokens:             ' + (r.tokens ?? '(none)'));
  console.log('  cost:               ' + (r.cost ?? '(none)'));
  console.log('  latency_ms:         ' + (r.latencyMs ?? '(none)'));
  if (r.contracts) {
    console.log('  contract detail:');
    for (const c of r.contracts) {
      console.log('    [' + (c.pass ? 'PASS' : 'FAIL') + '] ' + c.name + ': ' + c.detail);
    }
  }
  if (r.comparison) {
    console.log('  comparison (informational):');
    console.log('    hardFailures:     ' + r.comparison.hardFailures.length);
    console.log('    softRegressions:  ' + r.comparison.softRegressions.length);
    console.log('    improvements:     ' + r.comparison.improvements.length);
    console.log('    informational:    ' + r.comparison.informational.length);
  }
  if (r.taskErrorMessage) {
    console.log('  task_error_message: ' + r.taskErrorMessage);
  }
  if (r.error) {
    console.log('  error:              ' + r.error);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[E4] Live research evaluation runner');
  console.log('[E4] evaluator version: ' + EVALUATOR_VERSION);
  console.log('[E4] NEXT_URL: ' + NEXT_URL);

  let fixture: Fixture;
  try {
    fixture = await createFixture();
    console.log('[E4] fixture orgId=' + fixture.orgId);
  } catch (err) {
    console.error('[E4] INFRASTRUCTURE FAILURE (fixture):', err);
    process.exit(1);
  }

  let cookies: string;
  try {
    cookies = await login(fixture);
    console.log('[E4] login OK');
  } catch (err) {
    console.error('[E4] INFRASTRUCTURE FAILURE (login):', err);
    await cleanup(fixture);
    process.exit(1);
  }

  const reports: CaseReport[] = [];

  try {
    for (const liveCase of LIVE_CASES) {
      console.log('');
      console.log('[E4] running case: ' + liveCase.caseDef.caseId + ' (' + liveCase.companyName + ')');
      let report: CaseReport;
      try {
        report = await runCase(cookies, fixture, liveCase);
      } catch (err) {
        report = {
          caseId: liveCase.caseDef.caseId,
          input: liveCase.companyName,
          terminalStatus: null,
          hardContractResult: 'NOT_EVALUATED',
          sourceCount: null,
          verificationCount: null,
          provider: null,
          model: null,
          tokens: null,
          cost: null,
          latencyMs: null,
          taskId: null,
          workflowRunId: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      reports.push(report);
      printReport(report);
    }
  } finally {
    await cleanup(fixture);
  }

  console.log('');
  console.log('[E4] Summary:');
  let infraFailed = false;
  let hardFailed = false;
  for (const r of reports) {
    const status = r.error
      ? 'INFRA_FAILURE'
      : r.hardContractResult === 'PASS'
        ? 'PASS'
        : r.hardContractResult === 'FAIL'
          ? 'HARD_FAIL'
          : 'UNKNOWN';
    console.log(
      '  [' + status + '] ' + r.caseId + ' — ' + (r.error ?? r.terminalStatus ?? '?')
    );
    if (r.error) infraFailed = true;
    if (r.hardContractResult === 'FAIL') hardFailed = true;
  }

  if (infraFailed) {
    console.log('[E4] INFRASTRUCTURE FAILURE — at least one case could not be executed');
    process.exit(1);
  }
  if (hardFailed) {
    console.log('[E4] QUALITY FAILURE — at least one case failed a hard contract');
    console.log('[E4] (informational only; live quality does not fail the process)');
  }
  console.log('[E4] Live evaluation complete — informational only');
}

async function cleanup(fixture: Fixture): Promise<void> {
  console.log('[E4] Cleanup...');
  try {
    await superuserPool.query(
      `DELETE FROM app.audit_events WHERE organization_id = $1`,
      [fixture.orgId]
    );
    // V2-G.13: llm_usage has no ON DELETE CASCADE on organization_id,
    // so it must be removed before the organization row.
    await superuserPool.query(
      `DELETE FROM app.llm_usage WHERE organization_id = $1`,
      [fixture.orgId]
    );
    await superuserPool.query(
      `DELETE FROM app.organizations WHERE id = $1`,
      [fixture.orgId]
    );
    await superuserPool.query(
      `DELETE FROM auth.users WHERE email = $1`,
      [fixture.email]
    );
  } catch (err) {
    console.error('[E4] cleanup error:', err);
  }
  await superuserPool.end();
  console.log('[E4] Cleanup done');
}

main().catch((err) => {
  console.error('[E4] FATAL', err);
  process.exit(1);
});
