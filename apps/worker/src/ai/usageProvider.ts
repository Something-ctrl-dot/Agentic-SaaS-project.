/**
 * Phase 3.14: LLM usage accounting decorator.
 *
 * Wraps the selected LLMProvider and, inside a Temporal Activity context:
 *   1. Resolves taskId + organizationId from the workflow/activity context.
 *   2. Enforces the task-level observed-usage budget before the call.
 *   3. Records actual returned usage after the call.
 *
 * Context resolution is pluggable via UsageContextResolver:
 *   - Default resolver: Temporal Activity context + DB task lookup (production).
 *   - Injected resolver: any async function returning a UsageContext (tests).
 *
 * Outside a Temporal Activity context, the default resolver returns null and
 * the decorator passes through to the underlying provider without accounting.
 * This is required so provider tests keep working.
 *
 * Terminology: this is an OBSERVED-USAGE ceiling, not an exact external
 * spend cap. Token usage is only known after the provider returns.
 */

import { Context } from '@temporalio/activity';
import {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMProviderError,
} from '@agentic/ai';
import {
  recordUsage,
  getTaskUsage,
  findTaskByIdAdmin,
} from '@agentic/database';
import { estimateCost } from './costModel';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_TASK_TOKEN_BUDGET = 200_000;

export interface UsageContext {
  taskId: string;
  organizationId: string;
  activityId: string;
  attempt: number;
  operation: string;
}

export interface UsageContextResolver {
  resolve(): Promise<UsageContext | null>;
}

interface ActivityInfoShape {
  activityId?: string;
  attempt?: number;
  activityType?: string;
  workflowExecution?: { workflowId?: string };
}

function operationFromActivityType(activityType: string): string {
  if (activityType.startsWith('extract')) return 'extract';
  if (activityType.startsWith('synthesize')) return 'synthesize';
  if (activityType.startsWith('verify')) return 'verify';
  return activityType;
}

// task → organizationId cache. Task→org is immutable by schema. Bounded.
const TASK_ORG_CACHE_MAX = 500;
const taskOrgCache = new Map<string, string | null>();

async function resolveTaskOrg(taskId: string): Promise<string | null> {
  if (taskOrgCache.has(taskId)) {
    return taskOrgCache.get(taskId) ?? null;
  }
  const task = await findTaskByIdAdmin(taskId);
  const orgId = task ? task.organization_id : null;
  if (taskOrgCache.size >= TASK_ORG_CACHE_MAX) {
    const firstKey = taskOrgCache.keys().next().value;
    if (firstKey !== undefined) taskOrgCache.delete(firstKey);
  }
  taskOrgCache.set(taskId, orgId);
  return orgId;
}

/**
 * Default production resolver.
 *
 * Reads the current Temporal Activity context, derives taskId from the
 * workflow ID (`task-<uuid>`), and resolves organizationId via the trusted
 * task repository. Returns null when no Activity context exists, when the
 * workflowId does not match the dispatcher's convention, or when the task
 * cannot be found — the decorator then passes through without accounting.
 */
export class DefaultUsageContextResolver implements UsageContextResolver {
  async resolve(): Promise<UsageContext | null> {
    let info: ActivityInfoShape;
    try {
      info = Context.current().info as ActivityInfoShape;
    } catch {
      return null;
    }
    const workflowId = info.workflowExecution?.workflowId;
    const activityId = info.activityId;
    const attempt = info.attempt;
    const activityType = info.activityType;
    if (!workflowId || !activityId || typeof attempt !== 'number' || !activityType) {
      return null;
    }
    if (!workflowId.startsWith('task-')) return null;
    const taskId = workflowId.slice('task-'.length);
    if (!UUID_RE.test(taskId)) return null;

    const organizationId = await resolveTaskOrg(taskId);
    if (!organizationId) {
      console.warn(
        '[usageProvider] task not found for accounting; skipping',
        { taskId }
      );
      return null;
    }

    return {
      taskId,
      organizationId,
      activityId,
      attempt,
      operation: operationFromActivityType(activityType),
    };
  }
}

// callIndex per (activityId, attempt): a single Activity attempt may make
// multiple provider calls (extractClaims retries once on schema failure).
const callIndexes = new Map<string, number>();
const CALL_INDEX_MAX = 1000;

function nextCallIndex(activityId: string, attempt: number): number {
  const key = `${activityId}:${attempt}`;
  const current = callIndexes.get(key) ?? 0;
  callIndexes.set(key, current + 1);
  if (callIndexes.size >= CALL_INDEX_MAX) {
    const firstKey = callIndexes.keys().next().value;
    if (firstKey !== undefined && firstKey !== key) {
      callIndexes.delete(firstKey);
    }
  }
  return current;
}

function taskTokenBudget(): number {
  const raw = process.env.LLM_MAX_TASK_TOKENS;
  if (!raw) return DEFAULT_TASK_TOKEN_BUDGET;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TASK_TOKEN_BUDGET;
  return Math.floor(n);
}

/**
 * Pure budget check. Exposed for testing.
 * Throws LLMProviderError('BUDGET_EXCEEDED') when observed usage has
 * already reached the configured ceiling.
 */
export function checkTaskBudget(observedTokens: number, budget: number): void {
  if (observedTokens >= budget) {
    throw new LLMProviderError(
      'BUDGET_EXCEEDED',
      'Task LLM token budget exhausted.'
    );
  }
}

export class UsageRecordingProvider implements LLMProvider {
  readonly name: string;
  private readonly inner: LLMProvider;
  private readonly resolver: UsageContextResolver;

  constructor(inner: LLMProvider, resolver?: UsageContextResolver) {
    this.inner = inner;
    this.resolver = resolver ?? new DefaultUsageContextResolver();
    this.name = inner.name;
  }

  async generate(request: LLMRequest): Promise<LLMResponse> {
    const ctx = await this.resolver.resolve();
    if (!ctx) {
      // No Activity context or no resolvable task — pass through, no accounting.
      return this.inner.generate(request);
    }

    const usage = await getTaskUsage(ctx.taskId, ctx.organizationId);
    checkTaskBudget(usage.totalTokens, taskTokenBudget());

    const response = await this.inner.generate(request);

    const promptTokens = response.promptTokens ?? null;
    const completionTokens = response.completionTokens ?? null;
    const totalTokens =
      response.totalTokens !== undefined
        ? response.totalTokens
        : promptTokens !== null && completionTokens !== null
        ? promptTokens + completionTokens
        : null;

    const estimatedCost = estimateCost(
      this.inner.name,
      response.model,
      promptTokens,
      completionTokens
    );

    const callIndex = nextCallIndex(ctx.activityId, ctx.attempt);
    const idempotencyKey =
      `${ctx.taskId}:${ctx.activityId}:${ctx.attempt}:${callIndex}`;

    await recordUsage({
      organizationId: ctx.organizationId,
      taskId: ctx.taskId,
      operation: ctx.operation,
      provider: this.inner.name,
      model: response.model,
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCost,
      idempotencyKey,
    });

    return response;
  }
}
