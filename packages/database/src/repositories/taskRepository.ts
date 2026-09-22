import { PoolClient } from 'pg';
import pool from '../pool';
import dispatcherPool from '../pool-dispatcher';
import { withTenantContext } from '../transaction';

export type TaskStatus = 'CREATED' | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export type WorkflowKind = 'ping' | 'research_company';

export interface Task {
  id: string;
  organization_id: string;
  project_id: string | null;
  created_by: string;
  idempotency_key: string;
  status: TaskStatus;
  workflow_kind: WorkflowKind;
  cancellation_requested: boolean;
  input: Record<string, unknown> | null;
  output: Record<string, unknown> | null;
  error_message: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface CreateTaskInput {
  organizationId: string;
  projectId: string | null;
  userId: string;
  idempotencyKey: string;
  input?: Record<string, unknown>;
  workflowKind?: WorkflowKind;
  /**
   * Phase 3.17: optional per-organization ceiling on concurrently active
   * tasks (CREATED | QUEUED | RUNNING). When provided, createTaskWithOutbox
   * enforces it atomically inside the task-creation transaction. When
   * omitted, existing behavior is preserved (no limit).
   */
  activeLimit?: number;
}

export async function createTask(input: CreateTaskInput): Promise<Task> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, input, workflow_kind)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [input.organizationId, input.projectId, input.userId, input.idempotencyKey, input.input || null, input.workflowKind ?? 'ping']
    );
    return result.rows[0];
  });
}

export async function findTaskById(id: string, organizationId: string): Promise<Task | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      'SELECT * FROM app.tasks WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    return result.rows[0] || null;
  });
}

export async function findTaskByIdempotencyKey(
  idempotencyKey: string,
  organizationId: string
): Promise<Task | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      'SELECT * FROM app.tasks WHERE idempotency_key = $1 AND organization_id = $2',
      [idempotencyKey, organizationId]
    );
    return result.rows[0] || null;
  });
}

export async function transitionTaskStatus(
  id: string,
  organizationId: string,
  expectedStatus: TaskStatus,
  newStatus: TaskStatus,
  errorMessage?: string,
  output?: Record<string, unknown>
): Promise<Task | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      `UPDATE app.tasks
       SET status = $3,
           error_message = COALESCE($4, error_message),
           output = COALESCE($5::jsonb, output),
           version = version + 1,
           updated_at = now()
       WHERE id = $1 AND status = $2
       RETURNING *`,
      [id, expectedStatus, newStatus, errorMessage || null, output || null]
    );
    return result.rows[0] || null;
  });
}

export interface RequestCancellationResult {
  task: Task;
  transitioned: boolean;
}

export async function requestCancellation(
  taskId: string,
  organizationId: string
): Promise<RequestCancellationResult | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const lockResult = await client.query<Task>(
      'SELECT * FROM app.tasks WHERE id = $1 AND organization_id = $2 FOR UPDATE',
      [taskId, organizationId]
    );
    if (lockResult.rows.length === 0) return null;

    const task = lockResult.rows[0];

    if (task.status === 'COMPLETED' || task.status === 'FAILED' || task.status === 'CANCELLED') {
      return { task, transitioned: false };
    }

    if (task.status === 'CREATED') {
      const updated = await client.query<Task>(
        `UPDATE app.tasks
         SET cancellation_requested = TRUE,
             status = 'CANCELLED',
             version = version + 1,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [taskId]
      );
      await client.query(
        `UPDATE app.outbox_events
         SET status = 'DISPATCHED',
             lease_expires_at = NULL,
             lease_owner = NULL,
             updated_at = now()
         WHERE task_id = $1 AND status IN ('PENDING', 'DISPATCHING')`,
        [taskId]
      );
      return { task: updated.rows[0], transitioned: true };
    }

    if (task.status === 'QUEUED') {
      const outboxResult = await client.query<{ status: string }>(
        'SELECT status FROM app.outbox_events WHERE task_id = $1',
        [taskId]
      );
      const outboxStatus = outboxResult.rows[0]?.status;

      if (outboxStatus === 'PENDING') {
        const updated = await client.query<Task>(
          `UPDATE app.tasks
           SET cancellation_requested = TRUE,
               status = 'CANCELLED',
               version = version + 1,
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [taskId]
        );
        await client.query(
          `UPDATE app.outbox_events
           SET status = 'DISPATCHED',
               lease_expires_at = NULL,
               lease_owner = NULL,
               updated_at = now()
           WHERE task_id = $1 AND status = 'PENDING'`,
          [taskId]
        );
        return { task: updated.rows[0], transitioned: true };
      }

      const updated = await client.query<Task>(
        `UPDATE app.tasks
         SET cancellation_requested = TRUE,
             version = version + 1,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [taskId]
      );
      return { task: updated.rows[0], transitioned: false };
    }

    // RUNNING
    const updated = await client.query<Task>(
      `UPDATE app.tasks
       SET cancellation_requested = TRUE,
           version = version + 1,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [taskId]
    );
    return { task: updated.rows[0], transitioned: false };
  });
}

export interface CreateTaskWithOutboxResult {
  task: Task;
  created: boolean;
}

/**
 * Phase 3.17: thrown by createTaskWithOutbox when the organization has
 * reached its configured MAX_ACTIVE_TASKS_PER_ORGANIZATION ceiling.
 *
 * Distinguished from generic InputError so the API layer can map it to
 * HTTP 429 with code CONCURRENCY_LIMITED.
 */
export class ConcurrencyLimitError extends Error {
  readonly code = 'CONCURRENCY_LIMITED';
  readonly organizationId: string;
  readonly limit: number;

  constructor(organizationId: string, limit: number) {
    super('Too many active tasks for this organization.');
    this.name = 'ConcurrencyLimitError';
    this.organizationId = organizationId;
    this.limit = limit;
  }
}

export async function createTaskWithOutbox(
  input: CreateTaskInput
): Promise<CreateTaskWithOutboxResult> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    // Phase 3.17: serialize concurrent admissions for this organization.
    //
    // A transaction-scoped advisory lock keyed on the organization UUID is
    // used instead of "SELECT ... FOR UPDATE" on app.organizations. The
    // FOR UPDATE approach fails silently when the app_user role cannot see
    // the organization row due to RLS policies that key on app.current_user_id
    // (which withTenantContext does not set) — a zero-row SELECT ... FOR UPDATE
    // acquires no lock, and concurrent callers race through the active-count
    // check.
    //
    // pg_advisory_xact_lock is a standard Postgres primitive: it serializes
    // callers that pass the same key, is scoped to the current transaction,
    // and is released automatically on COMMIT or ROLLBACK. The lock does not
    // depend on RLS visibility of any row. Key is the 64-bit extended hash of
    // the organization's UUID text form.
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))',
      [input.organizationId]
    );

    // Idempotency check FIRST: an existing task must be returned even when
    // the organization is at capacity. Otherwise a valid retry would be
    // rejected with CONCURRENCY_LIMITED.
    const existingResult = await client.query<Task>(
      'SELECT * FROM app.tasks WHERE organization_id = $1 AND idempotency_key = $2',
      [input.organizationId, input.idempotencyKey]
    );
    if (existingResult.rows.length > 0) {
      return { task: existingResult.rows[0], created: false };
    }

    // Active-task admission control, if configured.
    if (input.activeLimit !== undefined) {
      const countResult = await client.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c
         FROM app.tasks
         WHERE organization_id = $1
           AND status IN ('CREATED','QUEUED','RUNNING')`,
        [input.organizationId]
      );
      const activeCount = countResult.rows[0]?.c ?? 0;
      if (activeCount >= input.activeLimit) {
        throw new ConcurrencyLimitError(input.organizationId, input.activeLimit);
      }
    }

    // Race is now impossible: we hold the org row lock and have confirmed
    // no existing idempotency_key row. The INSERT should always succeed.
    const insertResult = await client.query<Task>(
      `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, input, workflow_kind)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [input.organizationId, input.projectId, input.userId, input.idempotencyKey, input.input || null, input.workflowKind ?? 'ping']
    );

    const task = insertResult.rows[0];
    const workflowId = `task-${task.id}`;

    await client.query(
      `INSERT INTO app.workflow_runs (task_id, organization_id, temporal_workflow_id)
       VALUES ($1, $2, $3)`,
      [task.id, input.organizationId, workflowId]
    );

    await client.query(
      `INSERT INTO app.outbox_events (organization_id, task_id, event_type)
       VALUES ($1, $2, 'START_WORKFLOW')`,
      [input.organizationId, task.id]
    );

    return { task, created: true };
  });
}

export async function findTaskByIdAdmin(taskId: string): Promise<Task | null> {
  const result = await dispatcherPool.query<Task>(
    'SELECT * FROM app.tasks WHERE id = $1',
    [taskId]
  );
  return result.rows[0] || null;
}

export interface TransitionToQueuedResult {
  transitioned: boolean;
  task: Task;
}

export async function transitionTaskToQueued(
  taskId: string,
  organizationId: string
): Promise<TransitionToQueuedResult | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      `UPDATE app.tasks
       SET status = 'QUEUED',
           version = version + 1,
           updated_at = now()
       WHERE id = $1
         AND organization_id = $2
         AND status = 'CREATED'
         AND cancellation_requested = FALSE
       RETURNING *`,
      [taskId, organizationId]
    );

    if (result.rows.length > 0) {
      return { transitioned: true, task: result.rows[0] };
    }

    const current = await client.query<Task>(
      'SELECT * FROM app.tasks WHERE id = $1 AND organization_id = $2',
      [taskId, organizationId]
    );
    if (current.rows.length === 0) return null;
    return { transitioned: false, task: current.rows[0] };
  });
}

export async function findTasksNeedingCancellation(): Promise<Task[]> {
  // This query is used by the cancellation reconciler - no tenant context needed
  // because it's a system-level operation
  const result = await dispatcherPool.query<Task>(
    `SELECT * FROM app.tasks
     WHERE cancellation_requested = TRUE
       AND status IN ('QUEUED', 'RUNNING')`
  );
  return result.rows;
}

export interface CancellationCandidate {
  task_id: string;
  organization_id: string;
  task_status: TaskStatus;
  temporal_workflow_id: string;
  workflow_run_status: 'DISPATCH_PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
}

export async function findCancellationCandidates(
  limit: number = 50
): Promise<CancellationCandidate[]> {
  const result = await dispatcherPool.query<CancellationCandidate>(
    `SELECT
       t.id AS task_id,
       t.organization_id,
       t.status AS task_status,
       wr.temporal_workflow_id,
       wr.status AS workflow_run_status
     FROM app.tasks t
     INNER JOIN app.workflow_runs wr ON wr.task_id = t.id
     WHERE t.cancellation_requested = TRUE
       AND t.status = 'RUNNING'
       AND wr.status IN ('RUNNING', 'DISPATCH_PENDING')
     ORDER BY t.updated_at ASC
     LIMIT $1`,
    [limit]
  );
  return result.rows;
}

export async function findStaleWorkflowCandidates(
  limit: number = 50
): Promise<CancellationCandidate[]> {
  // Phase 3.13 / Phase 3.15: lifecycle convergence.
  //
  // Returns workflow_runs whose state may have diverged from Temporal
  // truth and needs to be re-checked against the authoritative Temporal
  // workflow state. The reconciler describes the workflow and converges
  // both projections to the same terminal state.
  //
  // Two cases are covered:
  //   1. wr.status = 'RUNNING'    — Phase 3.13's original case.
  //   2. wr.status = 'DISPATCH_PENDING' with a task already past
  //      CREATED/QUEUED — the Phase 3.15 crash window where the
  //      dispatcher started the workflow but died before writing
  //      updateWorkflowRunAfterStart. The task then progressed to a
  //      later status independently, leaving the workflow_run stale.
  //
  // A task still in CREATED/QUEUED with wr = DISPATCH_PENDING is a
  // legitimately pending initial dispatch and is intentionally excluded.
  // A task in CANCELLED with wr = DISPATCH_PENDING is also excluded:
  // the workflow was never started, so DISPATCH_PENDING is accurate.
  //
  // The cancellation_requested = FALSE filter deliberately excludes
  // tasks already handled by findCancellationCandidates, so the two
  // queries never return the same row.
  const result = await dispatcherPool.query<CancellationCandidate>(
    `SELECT
       t.id AS task_id,
       t.organization_id,
       t.status AS task_status,
       wr.temporal_workflow_id,
       wr.status AS workflow_run_status
     FROM app.tasks t
     INNER JOIN app.workflow_runs wr ON wr.task_id = t.id
     WHERE t.cancellation_requested = FALSE
       AND (
         wr.status = 'RUNNING'
         OR (
           wr.status = 'DISPATCH_PENDING'
           AND t.status IN ('RUNNING', 'COMPLETED', 'FAILED')
         )
       )
     ORDER BY t.updated_at ASC
     LIMIT $1`,
    [limit]
  );
  return result.rows;
}
