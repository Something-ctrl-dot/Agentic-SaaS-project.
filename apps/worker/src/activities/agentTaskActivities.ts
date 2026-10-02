import {
  createAgentTask,
  updateAgentTaskState,
  type AgentTask,
  type AgentName,
} from '@agentic/database';
import { ApplicationFailure } from '@temporalio/common';

/**
 * Temporal Activities: thin wrappers over the V2-A agentTaskRepository.
 *
 * Required by V2-C's Sam workflow: workflows cannot perform I/O directly,
 * so agent_task creation and state transitions need activity wrappers.
 */

export interface CreateAgentTaskActivityInput {
  organizationId: string;
  taskId: string;
  agent: AgentName;
  state: string;
  payload?: unknown;
}

export async function createAgentTaskActivity(
  input: CreateAgentTaskActivityInput
): Promise<AgentTask> {
  try {
    return await createAgentTask({
      organizationId: input.organizationId,
      taskId: input.taskId,
      agent: input.agent,
      state: input.state,
      payload: input.payload,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ApplicationFailure(msg, 'CreateAgentTaskError', true);
  }
}

export interface UpdateAgentTaskStateActivityInput {
  id: string;
  organizationId: string;
  state: string;
  payload?: unknown;
}

export async function updateAgentTaskStateActivity(
  input: UpdateAgentTaskStateActivityInput
): Promise<AgentTask | null> {
  return updateAgentTaskState(
    input.id,
    input.organizationId,
    input.state,
    input.payload ?? null
  );
}
