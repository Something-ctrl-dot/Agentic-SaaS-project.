import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import { resolveRequestId, REQUEST_ID_HEADER } from '@agentic/observability';
import { withRequestIdHeader } from '@/lib/requestId';
import { emitRateLimitAudit, emitConcurrencyLimitAudit } from '@/lib/auditHelpers';
import {
  checkMembership,
  checkProjectOwnership,
  createTaskWithOutbox,
  findWorkflowRunByTaskId,
  ConcurrencyLimitError,
  type WorkflowKind,
} from '@agentic/database';
import {
  checkRateLimit,
  getAgentRunLimit,
  getActiveTaskLimit,
  buildRateLimitedResponse,
} from '@/lib/rateLimit';

/**
 * POST /api/agents/run
 *
 * Thin domain adapter over the existing durable task system, for the
 * Sam agent-orchestration flow.
 *
 * Security boundary: `workflowKind` is hardcoded to 'agent_orchestration'
 * and the request schema is `.strict()` — clients cannot select or
 * influence internal workflow routing. Unknown fields (including
 * `workflowKind`, `kind`, `taskType`, `workflow`) are rejected with
 * VALIDATION_ERROR rather than silently ignored.
 *
 * Flow:
 *   HTTP → this route → createTaskWithOutbox(workflow_kind='agent_orchestration')
 *        → outbox → dispatcher → agentOrchestrationWorkflow
 */
const ROUTE_KEY = 'POST /api/agents/run';

const runAgentsSchema = z
  .object({
    organizationId: z.string().uuid('organizationId must be a UUID'),
    projectId: z.string().uuid('projectId must be a UUID').nullable().optional(),
    idempotencyKey: z
      .string()
      .min(1, 'idempotencyKey is required')
      .max(255, 'idempotencyKey must be at most 255 characters'),
    prompt: z
      .string({ invalid_type_error: 'prompt must be a string' })
      .transform((v) => v.trim())
      .pipe(
        z
          .string()
          .min(1, 'prompt must not be empty')
          .max(1000, 'prompt must be at most 1000 characters')
      ),
  })
  .strict();

async function handlePost(request: Request, requestId: string): Promise<Response> {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const bodyRaw = await request.json().catch(() => ({}));
    const body: Record<string, unknown> =
      typeof bodyRaw === 'object' && bodyRaw !== null
        ? (bodyRaw as Record<string, unknown>)
        : {};
    const auditOrgId =
      typeof body.organizationId === 'string' ? body.organizationId : undefined;

    const rl = checkRateLimit(user.id, ROUTE_KEY, getAgentRunLimit());
    if (!rl.allowed) {
      emitRateLimitAudit({
        organizationId: auditOrgId,
        actorUserId: user.id,
        routeKey: ROUTE_KEY,
        requestId,
        limit: rl.limit,
      });
      return buildRateLimitedResponse(rl);
    }

    const parsed = runAgentsSchema.safeParse(body);

    if (!parsed.success) {
      const firstError = parsed.error.errors[0];
      return apiError(
        'VALIDATION_ERROR',
        firstError?.message || 'Invalid input',
        400
      );
    }

    const { organizationId, projectId, idempotencyKey, prompt } = parsed.data;

    const membership = await checkMembership(user.id, organizationId);
    if (!membership.isMember) {
      return apiError('FORBIDDEN', 'Not a member of this organization.', 403);
    }

    if (projectId) {
      const ownsProject = await checkProjectOwnership(
        user.id,
        organizationId,
        projectId
      );
      if (!ownsProject) {
        return apiError(
          'FORBIDDEN',
          'Project does not belong to this organization.',
          403
        );
      }
    }

    let task;
    let created;
    try {
      const result = await createTaskWithOutbox({
        organizationId,
        projectId: projectId ?? null,
        userId: user.id,
        idempotencyKey,
        input: { prompt, requestId },
        // 'agent_orchestration' is enforced at runtime by the extended
        // CHECK constraint in migration 010. The WorkflowKind TypeScript
        // union in @agentic/database is intentionally not widened during
        // V2-C (taskRepository.ts is frozen). We assert the value here.
        workflowKind: 'agent_orchestration' as unknown as WorkflowKind,
        activeLimit: getActiveTaskLimit(),
      });
      task = result.task;
      created = result.created;
    } catch (err) {
      if (err instanceof ConcurrencyLimitError) {
        emitConcurrencyLimitAudit({
          organizationId: err.organizationId,
          actorUserId: user.id,
          routeKey: ROUTE_KEY,
          requestId,
          limit: err.limit,
        });
        return apiError(
          'CONCURRENCY_LIMITED',
          'Too many active tasks for this organization.',
          429
        );
      }
      throw err;
    }

    const workflowRun = await findWorkflowRunByTaskId(task.id, organizationId);

    return Response.json(
      { task, workflowRun, created },
      { status: created ? 201 : 200 }
    );
  } catch (err) {
    console.error('Agent run creation error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}

export async function POST(request: Request): Promise<Response> {
  const { id: requestId } = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
  const response = await handlePost(request, requestId);
  return withRequestIdHeader(response, requestId);
}
