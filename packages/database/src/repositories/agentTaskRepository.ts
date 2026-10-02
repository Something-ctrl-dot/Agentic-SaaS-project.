import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export type AgentName = 'sam' | 'aria' | 'leo' | 'kai' | 'maya';

export interface AgentTask {
  id: string;
  organization_id: string;
  task_id: string | null;
  agent: AgentName;
  state: string;
  payload: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface CreateAgentTaskInput {
  organizationId: string;
  taskId?: string | null;
  agent: AgentName;
  state?: string;
  payload?: unknown;
}

export async function createAgentTask(
  input: CreateAgentTaskInput
): Promise<AgentTask> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<AgentTask>(
      `INSERT INTO app.agent_tasks
         (organization_id, task_id, agent, state, payload)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        input.organizationId,
        input.taskId ?? null,
        input.agent,
        input.state ?? 'pending',
        input.payload ?? null,
      ]
    );
    return result.rows[0];
  });
}

export async function updateAgentTaskState(
  id: string,
  organizationId: string,
  state: string,
  payload: unknown
): Promise<AgentTask | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<AgentTask>(
      `UPDATE app.agent_tasks
          SET state = $3,
              payload = COALESCE($4, payload),
              updated_at = now()
        WHERE id = $1 AND organization_id = $2
        RETURNING *`,
      [id, organizationId, state, payload ?? null]
    );
    return result.rows[0] || null;
  });
}

export async function listAgentTasksByTask(
  taskId: string,
  organizationId: string
): Promise<AgentTask[]> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<AgentTask>(
      `SELECT * FROM app.agent_tasks
       WHERE task_id = $1 AND organization_id = $2
       ORDER BY created_at ASC`,
      [taskId, organizationId]
    );
    return result.rows;
  });
}
