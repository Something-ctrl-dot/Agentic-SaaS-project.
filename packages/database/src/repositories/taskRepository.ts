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

export async function createTaskWithOutbox(
  input: CreateTaskInput
): Promise<CreateTaskWithOutboxResult> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const insertResult = await client.query<Task>(
      `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, input, workflow_kind)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (organization_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [input.organizationId, input.projectId, input.userId, input.idempotencyKey, input.input || null, input.workflowKind ?? 'ping']
    );

    if (insertResult.rows.length === 0) {
      const existingResult = await client.query<Task>(
        `SELECT * FROM app.tasks WHERE organization_id = $1 AND idempotency_key = $2`,
        [input.organizationId, input.idempotencyKey]
      );
      return { task: existingResult.rows[0], created: false };
    }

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
  // Phase 3.13: lifecycle convergence.
  // Returns workflow_runs that are still marked RUNNING in the database
  // but whose associated task is no longer being actively reconciled by
  // the cancellation path. The reconciler will describe the Temporal
  // workflow and converge both projections to the same terminal state.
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
       AND wr.status = 'RUNNING'
     ORDER BY t.updated_at ASC
     LIMIT $1`,
    [limit]
  );
  return result.rows;
}
