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
} from '@agentic/database';
import {
  checkRateLimit,
  getTaskCreateLimit,
  getActiveTaskLimit,
  buildRateLimitedResponse,
} from '@/lib/rateLimit';

const ROUTE_KEY = 'POST /api/tasks';

const createTaskSchema = z.object({
  organizationId: z.string().uuid('organizationId must be a UUID'),
  projectId: z.string().uuid('projectId must be a UUID').nullable().optional(),
  idempotencyKey: z.string().min(1, 'idempotencyKey is required').max(255),
  input: z.record(z.unknown()).optional(),
});

async function handlePost(request: Request, requestId: string): Promise<Response> {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    // Parse body first so the org is available for the best-effort
    // rate-limit audit. Behavior and response codes are unchanged —
    // the rate limiter still short-circuits the request before any DB
    // work or validation runs.
    const bodyRaw = await request.json().catch(() => ({}));
    const body: Record<string, unknown> =
      typeof bodyRaw === 'object' && bodyRaw !== null
        ? (bodyRaw as Record<string, unknown>)
        : {};
    const auditOrgId =
      typeof body.organizationId === 'string' ? body.organizationId : undefined;

    const rl = checkRateLimit(user.id, ROUTE_KEY, getTaskCreateLimit());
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

    const parsed = createTaskSchema.safeParse(body);

    if (!parsed.success) {
      const firstError = parsed.error.errors[0];
      return apiError('VALIDATION_ERROR', firstError?.message || 'Invalid input', 400);
    }

    const { organizationId, projectId, idempotencyKey, input } = parsed.data;

    const membership = await checkMembership(user.id, organizationId);
    if (!membership.isMember) {
      return apiError('FORBIDDEN', 'Not a member of this organization.', 403);
    }

    if (projectId) {
      const ownsProject = await checkProjectOwnership(user.id, organizationId, projectId);
      if (!ownsProject) {
        return apiError('FORBIDDEN', 'Project does not belong to this organization.', 403);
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
        input: { ...(input ?? {}), requestId },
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
    console.error('Task creation error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}

export async function POST(request: Request): Promise<Response> {
  const { id: requestId } = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
  const response = await handlePost(request, requestId);
  return withRequestIdHeader(response, requestId);
}
