import { PoolClient } from 'pg';
import dispatcherPool from '../pool-dispatcher';
import { withTenantContext } from '../transaction';

export type WorkflowStatus = 'DISPATCH_PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface WorkflowRun {
  id: string;
  task_id: string;
  organization_id: string;
  temporal_workflow_id: string;
  temporal_run_id: string | null;
  status: WorkflowStatus;
  error_message: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export async function createDispatchPendingWorkflowRun(
  taskId: string,
  organizationId: string,
  temporalWorkflowId: string
): Promise<WorkflowRun> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<WorkflowRun>(
      `INSERT INTO app.workflow_runs (task_id, organization_id, temporal_workflow_id)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [taskId, organizationId, temporalWorkflowId]
    );
    return result.rows[0];
  });
}

export async function updateWorkflowRunAfterStart(
  taskId: string,
  organizationId: string,
  temporalRunId: string
): Promise<WorkflowRun | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<WorkflowRun>(
      `UPDATE app.workflow_runs
       SET temporal_run_id = $2,
           status = 'RUNNING',
           started_at = now(),
           updated_at = now()
       WHERE task_id = $1
       RETURNING *`,
      [taskId, temporalRunId]
    );
    return result.rows[0] || null;
  });
}

export async function updateWorkflowRunStatus(
  taskId: string,
  organizationId: string,
  status: WorkflowStatus,
  errorMessage?: string
): Promise<WorkflowRun | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<WorkflowRun>(
      `UPDATE app.workflow_runs
       SET status = $2,
           error_message = COALESCE($3, error_message),
           completed_at = CASE WHEN $2 IN ('COMPLETED','FAILED','CANCELLED') THEN now() ELSE completed_at END,
           updated_at = now()
       WHERE task_id = $1
         AND organization_id = $4
       RETURNING *`,
      [taskId, status, errorMessage || null, organizationId]
    );
    return result.rows[0] || null;
  });
}

export async function findWorkflowRunByTaskId(
  taskId: string,
  organizationId: string
): Promise<WorkflowRun | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<WorkflowRun>(
      'SELECT * FROM app.workflow_runs WHERE task_id = $1 AND organization_id = $2',
      [taskId, organizationId]
    );
    return result.rows[0] || null;
  });
}

export async function findWorkflowRunByTaskIdAdmin(
  taskId: string
): Promise<WorkflowRun | null> {
  const result = await dispatcherPool.query<WorkflowRun>(
    'SELECT * FROM app.workflow_runs WHERE task_id = $1',
    [taskId]
  );
  return result.rows[0] || null;
}
