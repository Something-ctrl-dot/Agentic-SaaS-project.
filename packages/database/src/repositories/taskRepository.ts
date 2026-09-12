import { PoolClient } from 'pg';
import pool from '../pool';
import { withTenantContext } from '../transaction';

export type TaskStatus = 'CREATED' | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface Task {
  id: string;
  organization_id: string;
  project_id: string | null;
  created_by: string;
  idempotency_key: string;
  status: TaskStatus;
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
}

export async function createTask(input: CreateTaskInput): Promise<Task> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      `INSERT INTO app.tasks (organization_id, project_id, created_by, idempotency_key, input)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [input.organizationId, input.projectId, input.userId, input.idempotencyKey, input.input || null]
    );
    return result.rows[0];
  });
}

export async function findTaskById(id: string, organizationId: string): Promise<Task | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      'SELECT * FROM app.tasks WHERE id = $1',
      [id]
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
      'SELECT * FROM app.tasks WHERE idempotency_key = $1',
      [idempotencyKey]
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

export async function requestCancellation(id: string, organizationId: string): Promise<Task | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<Task>(
      `UPDATE app.tasks
       SET cancellation_requested = TRUE,
           version = version + 1,
           updated_at = now()
       WHERE id = $1
         AND status IN ('CREATED', 'QUEUED', 'RUNNING')
       RETURNING *`,
      [id]
    );
    return result.rows[0] || null;
  });
}

export async function findTasksNeedingCancellation(): Promise<Task[]> {
  // This query is used by the cancellation reconciler - no tenant context needed
  // because it's a system-level operation
  const result = await pool.query<Task>(
    `SELECT * FROM app.tasks
     WHERE cancellation_requested = TRUE
       AND status IN ('QUEUED', 'RUNNING')`
  );
  return result.rows;
}
