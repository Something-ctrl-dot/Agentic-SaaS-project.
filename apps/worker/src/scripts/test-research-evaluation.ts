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

import * as fs from 'node:fs';
import * as path from 'node:path';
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
// V2-G.26: bounded grace period to observe terminal convergence after
// requesting cancellation when the main polling window expires.
// Does NOT change POLL_TIMEOUT_MS.
const CANCELLATION_GRACE_MS = 60_000;

// V2-G.28: pure lifecycle decision helper. Centralizes the rule for
// "may cleanup proceed after a polling timeout?" so a deterministic
// fault-injection regression can exercise it without any I/O.
// No side effects, no clock, no env reads.
export interface LifecycleDecision {
  cleanupAllowed: boolean;
  cleanupDeferred: boolean;
  cleanupReason: string | null;
}

export function decideLifecycleOutcome(input: {
  timeoutReached: boolean;
  cancelRequestOk: boolean;
  converged: boolean;
}): LifecycleDecision {
  // No timeout: normal COMPLETED/FAILED terminal path. Cleanup always allowed.
  if (!input.timeoutReached) {
    return { cleanupAllowed: true, cleanupDeferred: false, cleanupReason: null };
  }
  // Timeout + cancellation converged to a terminal state: safe to cleanup.
  if (input.converged) {
    return { cleanupAllowed: true, cleanupDeferred: false, cleanupReason: null };
  }
  // Timeout + not converged: forbid cleanup, preserve fixture.
  return {
    cleanupAllowed: false,
    cleanupDeferred: true,
    cleanupReason: input.cancelRequestOk
      ? 'task did not reach terminal status within cancellation grace period'
      : 'cancellation request did not produce a confirmable terminal state',
  };
}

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

interface UsageSummaryEntry {
  provider: string;
  model: string;
  totalTokens: number | null;
  estimatedCost: number | null;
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
  /**
   * V2-G.21: per-case timing. Milliseconds since epoch, consistent with
   * existing Date.now() usage. A field is null when the timing point
   * genuinely does not exist for that case outcome.
   */
  postedAt: number | null;
  firstPollAt: number | null;
  terminalAt: number | null;
  pollDurationMs: number | null;
  totalDurationMs: number | null;
  /**
   * V2-G.21: safe structured summary of provider/model/token/cost rows
   * already available from readUsage(). Never contains credentials,
   * headers, prompts, or raw env values.
   */
  usageSummary: UsageSummaryEntry[] | null;
  /**
   * V2-G.26: lifecycle safety diagnostics. Recorded when E4's polling window
   * expires. `cleanupDeferred` true means the fixture MUST NOT be cleaned up
   * because terminal convergence was not proven.
   */
  cancellationRequested: boolean;
  cancellationRequestStatus: number | null;
  cancellationConverged: boolean | null;
  cleanupDeferred: boolean;
  cleanupReason: string | null;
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

/**
 * V2-G.26: request cancellation of a task through the existing authenticated
 * HTTP endpoint. Reuses the production cancellation path instead of
 * manipulating task state directly. Returns HTTP status and parsed body so
 * callers can distinguish "already terminal" (200) from "cancellation
 * requested" (202).
 */
async function requestTaskCancellation(
  cookies: string,
  taskId: string,
  orgId: string
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${NEXT_URL}/api/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookies },
    body: JSON.stringify({ organizationId: orgId }),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

/**
 * V2-G.26: after requesting cancellation, observe the task for up to
 * `timeoutMs` looking for a terminal state. Uses the same authenticated
 * getTask polling path as the main loop. Returns the terminal task, or
 * null if no terminal status was observed in the grace window.
 */
async function waitForTerminal(
  cookies: string,
  taskId: string,
  orgId: string,
  timeoutMs: number
): Promise<ApiTask | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = await getTask(cookies, taskId, orgId);
    if (t && TERMINAL_STATUSES.has(t.status)) return t;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

/**
 * V2-G.21: resolve which LIVE_CASES to run based on the E4_CASES env var.
 * - Absent or empty: run all LIVE_CASES (existing behavior).
 * - Comma-separated case IDs: run ONLY those, in original LIVE_CASES order.
 * - Unknown case ID: throw so main() exits non-zero BEFORE any fixture work.
 */
function resolveSelectedCases(): LiveCase[] {
  const raw = process.env.E4_CASES;
  if (raw === undefined || raw.trim() === '') return LIVE_CASES;

  const requested = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (requested.length === 0) return LIVE_CASES;

  const known = new Set(LIVE_CASES.map((c) => c.caseDef.caseId));
  const unknown = requested.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(
      'E4_CASES references unknown case id(s): ' +
        unknown.join(', ') +
        ' — known: ' +
        Array.from(known).join(', ')
    );
  }

  const requestedSet = new Set(requested);
  return LIVE_CASES.filter((c) => requestedSet.has(c.caseDef.caseId));
}

/**
 * V2-G.21: write a machine-readable JSON report for the current run.
 * Deterministic structure; no env dumps; no secrets; no headers.
 * Write failures are surfaced (thrown) so main() can report them.
 */
function writeJsonReport(reports: CaseReport[], targetPath: string): void {
  const safeReports = reports.map((r) => ({
    caseId: r.caseId,
    input: r.input,
    terminalStatus: r.terminalStatus,
    hardContractResult: r.hardContractResult,
    taskId: r.taskId,
    workflowRunId: r.workflowRunId,
    provider: r.provider,
    model: r.model,
    tokens: r.tokens,
    cost: r.cost,
    latencyMs: r.latencyMs,
    sourceCount: r.sourceCount,
    verificationCount: r.verificationCount,
    evaluatorVersion: r.evaluatorVersion ?? null,
    postedAt: r.postedAt,
    firstPollAt: r.firstPollAt,
    terminalAt: r.terminalAt,
    pollDurationMs: r.pollDurationMs,
    totalDurationMs: r.totalDurationMs,
    usageSummary: r.usageSummary,
    taskErrorMessage: r.taskErrorMessage ?? null,
    cancellationRequested: r.cancellationRequested,
    cancellationRequestStatus: r.cancellationRequestStatus,
    cancellationConverged: r.cancellationConverged,
    cleanupDeferred: r.cleanupDeferred,
    cleanupReason: r.cleanupReason,
    error: r.error,
    contracts: r.contracts ?? null,
    signals: r.signals ?? null,
    comparison: r.comparison ?? null,
  }));
  const payload = {
    schemaVersion: 'v2-g.21',
    generatedAt: new Date().toISOString(),
    evaluatorVersion: EVALUATOR_VERSION,
    reports: safeReports,
  };
  fs.writeFileSync(targetPath, JSON.stringify(payload, null, 2), 'utf8');
}

function defaultReportPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(__dirname, '..', '..', `e4-report-${stamp}.json`);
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
    postedAt: null,
    firstPollAt: null,
    terminalAt: null,
    pollDurationMs: null,
    totalDurationMs: null,
    usageSummary: null,
    cancellationRequested: false,
    cancellationRequestStatus: null,
    cancellationConverged: null,
    cleanupDeferred: false,
    cleanupReason: null,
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

  baseReport.postedAt = Date.now();
  baseReport.taskId = created.id;

  let terminal: ApiTask;
  try {
    baseReport.firstPollAt = Date.now();
    terminal = await pollUntilTerminal(cookies, created.id, fixture.orgId);
    baseReport.terminalAt = Date.now();
  } catch (err) {
    const now = Date.now();
    if (baseReport.firstPollAt !== null) {
      baseReport.pollDurationMs = now - baseReport.firstPollAt;
    }
    if (baseReport.postedAt !== null) {
      baseReport.totalDurationMs = now - baseReport.postedAt;
    }
    // V2-G.20: capture the workflow's own error before cleanup.
    try {
      baseReport.taskErrorMessage = await readTaskError(created.id);
    } catch {
      baseReport.taskErrorMessage = null;
    }
    // V2-G.21: attempt usage capture BEFORE cleanup (failure-safe).
    try {
      const usage = await readUsage(created.id);
      if (usage.length > 0) {
        baseReport.usageSummary = usage.map((u) => ({
          provider: u.provider,
          model: u.model,
          totalTokens: u.total_tokens,
          estimatedCost: u.estimated_cost === null ? null : Number(u.estimated_cost),
        }));
      }
    } catch (usageErr) {
      console.warn(
        '[E4] usage read failed in catch path (non-fatal): ' +
          (usageErr instanceof Error ? usageErr.message : String(usageErr))
      );
    }

    // V2-G.26: lifecycle safety. The task did not reach terminal status
    // within the main polling window. Before allowing cleanup to run, we
    // must either (a) cause the underlying workflow to reach a terminal
    // state through the existing cancellation path, or (b) preserve the
    // fixture for explicit reconciliation.
    console.warn('[E4] poll timeout reached; requesting task cancellation');

    let cancelOk = false;
    try {
      const cancelRes = await requestTaskCancellation(cookies, created.id, fixture.orgId);
      baseReport.cancellationRequested = true;
      baseReport.cancellationRequestStatus = cancelRes.status;
      cancelOk = cancelRes.status === 200 || cancelRes.status === 202;
      if (!cancelOk) {
        console.warn(
          '[E4] cancellation request returned unexpected status ' + cancelRes.status
        );
      }
    } catch (cancelErr) {
      baseReport.cancellationRequested = true;
      baseReport.cancellationRequestStatus = null;
      console.warn(
        '[E4] cancellation request failed: ' +
          (cancelErr instanceof Error ? cancelErr.message : String(cancelErr))
      );
    }

    // Bounded observation window after cancellation request.
    let converged: ApiTask | null = null;
    try {
      converged = await waitForTerminal(
        cookies,
        created.id,
        fixture.orgId,
        CANCELLATION_GRACE_MS
      );
    } catch {
      converged = null;
    }

    if (converged) {
      baseReport.cancellationConverged = true;
      baseReport.terminalStatus = converged.status;
      baseReport.terminalAt = Date.now();
      if (baseReport.firstPollAt !== null && baseReport.terminalAt !== null) {
        baseReport.pollDurationMs = baseReport.terminalAt - baseReport.firstPollAt;
      }
      if (baseReport.postedAt !== null && baseReport.terminalAt !== null) {
        baseReport.totalDurationMs = baseReport.terminalAt - baseReport.postedAt;
      }
      try {
        baseReport.workflowRunId = await readWorkflowRunId(converged.id);
      } catch {
        // Non-fatal; leave workflowRunId as-is.
      }
      try {
        baseReport.taskErrorMessage = await readTaskError(converged.id);
      } catch {
        // keep previously captured value
      }
      try {
        const usage = await readUsage(converged.id);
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
          baseReport.usageSummary = usage.map((u) => ({
            provider: u.provider,
            model: u.model,
            totalTokens: u.total_tokens,
            estimatedCost: u.estimated_cost === null ? null : Number(u.estimated_cost),
          }));
        }
      } catch {
        // keep previously captured value
      }
      {
        const decision = decideLifecycleOutcome({
          timeoutReached: true,
          cancelRequestOk: cancelOk,
          converged: true,
        });
        if (decision.cleanupDeferred) {
          baseReport.cleanupDeferred = true;
          baseReport.cleanupReason = decision.cleanupReason;
        } else {
          baseReport.cleanupDeferred = false;
          baseReport.cleanupReason = null;
        }
      }
      console.warn(
        '[E4] lifecycle safety: cancellation converged to terminal status ' +
          converged.status + '; cleanup will proceed'
      );
    } else {
      baseReport.cancellationConverged = false;
      {
        const decision = decideLifecycleOutcome({
          timeoutReached: true,
          cancelRequestOk: cancelOk,
          converged: false,
        });
        if (decision.cleanupDeferred) {
          baseReport.cleanupDeferred = true;
          baseReport.cleanupReason = decision.cleanupReason;
        } else {
          baseReport.cleanupDeferred = false;
          baseReport.cleanupReason = null;
        }
      }
      console.warn(
        '[E4] lifecycle safety: cleanup DEFERRED — ' + baseReport.cleanupReason
      );
    }

    return {
      ...baseReport,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  baseReport.latencyMs = Date.now() - t0;
  if (baseReport.firstPollAt !== null && baseReport.terminalAt !== null) {
    baseReport.pollDurationMs = baseReport.terminalAt - baseReport.firstPollAt;
  }
  if (baseReport.postedAt !== null && baseReport.terminalAt !== null) {
    baseReport.totalDurationMs = baseReport.terminalAt - baseReport.postedAt;
  }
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

  // V2-G.21: usage read is now failure-safe.
  try {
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
      baseReport.usageSummary = usage.map((u) => ({
        provider: u.provider,
        model: u.model,
        totalTokens: u.total_tokens,
        estimatedCost: u.estimated_cost === null ? null : Number(u.estimated_cost),
      }));
    }
  } catch (usageErr) {
    console.warn(
      '[E4] usage read failed (non-fatal): ' +
        (usageErr instanceof Error ? usageErr.message : String(usageErr))
    );
    baseReport.usageSummary = null;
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
  if (r.cancellationRequested) {
    console.log('  cancellation_requested:      true');
    console.log('  cancellation_request_status: ' + (r.cancellationRequestStatus ?? '(none)'));
  }
  if (r.cancellationConverged !== null) {
    console.log('  cancellation_converged:      ' + r.cancellationConverged);
  }
  if (r.cleanupDeferred) {
    console.log('  cleanup_deferred:            true');
    console.log('  cleanup_reason:              ' + (r.cleanupReason ?? '(none)'));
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

  // V2-G.21: resolve selected cases BEFORE any fixture side effects.
  let selectedCases: LiveCase[];
  try {
    selectedCases = resolveSelectedCases();
  } catch (err) {
    console.error('[E4] CONFIG ERROR: ' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
  console.log('[E4] selected cases: ' + selectedCases.map((c) => c.caseDef.caseId).join(', '));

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
  let cleanupAllowed = true;

  try {
    for (const liveCase of selectedCases) {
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
          postedAt: null,
          firstPollAt: null,
          terminalAt: null,
          pollDurationMs: null,
          totalDurationMs: null,
          usageSummary: null,
          cancellationRequested: false,
          cancellationRequestStatus: null,
          cancellationConverged: null,
          cleanupDeferred: false,
          cleanupReason: null,
        };
      }
      reports.push(report);
      printReport(report);

      // V2-G.26: lifecycle safety. If the case deferred cleanup, do not run
      // further cases; the fixture must be preserved intact for explicit
      // reconciliation.
      if (report.cleanupDeferred) {
        cleanupAllowed = false;
        console.log('');
        console.log('[E4] lifecycle safety: stopping further cases to preserve fixture');
        break;
      }
    }
  } finally {
    if (cleanupAllowed) {
      await cleanup(fixture);
    } else {
      // V2-G.26: do NOT delete the fixture. Its Temporal workflow may still
      // be running. Preserve identifiers for explicit reconciliation.
      console.log('');
      console.log('[E4] Cleanup DEFERRED (lifecycle safety)');
      console.log('[E4] Fixture preserved for explicit reconciliation:');
      console.log('[E4]   orgId:     ' + fixture.orgId);
      console.log('[E4]   projectId: ' + fixture.projectId);
      console.log('[E4]   email:     ' + fixture.email);
      await superuserPool.end();
    }
  }

  // V2-G.21: write machine-readable report BEFORE summary/exits.
  const reportPath = process.env.E4_REPORT_PATH || defaultReportPath();
  try {
    writeJsonReport(reports, reportPath);
    console.log('');
    console.log('[E4] report written: ' + reportPath);
  } catch (writeErr) {
    console.error(
      '[E4] failed to write JSON report to ' + reportPath + ': ' +
        (writeErr instanceof Error ? writeErr.message : String(writeErr))
    );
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
    if (r.cleanupDeferred) infraFailed = true;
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

// V2-G.28: auto-run only when this file is the process entry point.
// Importing this module from a test must not start the live E4 harness.
if (
  typeof require !== "undefined" &&
  typeof module !== "undefined" &&
  require.main === module
) {
  main().catch((err) => {
    console.error('[E4] FATAL', err);
    process.exit(1);
  });
}
