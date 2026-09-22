import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export interface RecordUsageInput {
  organizationId: string;
  taskId: string | null;
  operation: string;
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedCost: number | null;
  idempotencyKey: string;
}

export interface RecordUsageResult {
  recorded: boolean;
  id: string | null;
}

/**
 * Phase 3.14: append-only LLM usage record.
 *
 * Duplicate idempotency keys are silently ignored (ON CONFLICT DO NOTHING).
 * The caller learns whether the row was actually inserted via `recorded`.
 * Never updates or deletes existing rows.
 */
export async function recordUsage(input: RecordUsageInput): Promise<RecordUsageResult> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO app.llm_usage
         (organization_id, task_id, operation, provider, model,
          prompt_tokens, completion_tokens, total_tokens,
          estimated_cost, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.organizationId,
        input.taskId,
        input.operation,
        input.provider,
        input.model,
        input.promptTokens,
        input.completionTokens,
        input.totalTokens,
        input.estimatedCost,
        input.idempotencyKey,
      ]
    );
    if (result.rows.length === 0) {
      return { recorded: false, id: null };
    }
    return { recorded: true, id: result.rows[0].id };
  });
}

export interface TaskUsage {
  totalTokens: number;
  estimatedCost: number;
  recordCount: number;
}

export async function getTaskUsage(
  taskId: string,
  organizationId: string
): Promise<TaskUsage> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const r = await client.query<{
      total_tokens: string;
      estimated_cost: string;
      cnt: string;
    }>(
      `SELECT
         COALESCE(SUM(total_tokens), 0)::text AS total_tokens,
         COALESCE(SUM(estimated_cost), 0)::text AS estimated_cost,
         COUNT(*)::text AS cnt
       FROM app.llm_usage
       WHERE task_id = $1 AND organization_id = $2`,
      [taskId, organizationId]
    );
    const row = r.rows[0];
    return {
      totalTokens: parseInt(row.total_tokens, 10),
      estimatedCost: parseFloat(row.estimated_cost),
      recordCount: parseInt(row.cnt, 10),
    };
  });
}

export interface UsageBucket {
  dimension: string;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCost: number;
  recordCount: number;
}

export interface OrganizationUsageSummary {
  total: {
    totalTokens: number;
    estimatedCost: number;
    recordCount: number;
  };
  byProvider: UsageBucket[];
  byModel: UsageBucket[];
  byOperation: UsageBucket[];
}

export interface OrganizationUsageOptions {
  since?: Date;
  until?: Date;
}

export async function getOrganizationUsage(
  organizationId: string,
  options: OrganizationUsageOptions = {}
): Promise<OrganizationUsageSummary> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const params: unknown[] = [organizationId];
    let where = 'organization_id = $1';
    if (options.since) {
      params.push(options.since);
      where += ` AND created_at >= $${params.length}`;
    }
    if (options.until) {
      params.push(options.until);
      where += ` AND created_at < $${params.length}`;
    }

    const totalQ = await client.query<{
      total_tokens: string;
      estimated_cost: string;
      cnt: string;
    }>(
      `SELECT
         COALESCE(SUM(total_tokens), 0)::text AS total_tokens,
         COALESCE(SUM(estimated_cost), 0)::text AS estimated_cost,
         COUNT(*)::text AS cnt
       FROM app.llm_usage WHERE ${where}`,
      params
    );

    const bucket = async (col: string): Promise<UsageBucket[]> => {
      const r = await client.query<{
        dimension: string;
        total_tokens: string;
        prompt_tokens: string;
        completion_tokens: string;
        estimated_cost: string;
        cnt: string;
      }>(
        `SELECT
           ${col} AS dimension,
           COALESCE(SUM(total_tokens), 0)::text AS total_tokens,
           COALESCE(SUM(prompt_tokens), 0)::text AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)::text AS completion_tokens,
           COALESCE(SUM(estimated_cost), 0)::text AS estimated_cost,
           COUNT(*)::text AS cnt
         FROM app.llm_usage WHERE ${where}
         GROUP BY ${col}
         ORDER BY 2 DESC`,
        params
      );
      return r.rows.map((row) => ({
        dimension: row.dimension,
        totalTokens: parseInt(row.total_tokens, 10),
        promptTokens: parseInt(row.prompt_tokens, 10),
        completionTokens: parseInt(row.completion_tokens, 10),
        estimatedCost: parseFloat(row.estimated_cost),
        recordCount: parseInt(row.cnt, 10),
      }));
    };

    const total = totalQ.rows[0];
    return {
      total: {
        totalTokens: parseInt(total.total_tokens, 10),
        estimatedCost: parseFloat(total.estimated_cost),
        recordCount: parseInt(total.cnt, 10),
      },
      byProvider: await bucket('provider'),
      byModel: await bucket('model'),
      byOperation: await bucket('operation'),
    };
  });
}
