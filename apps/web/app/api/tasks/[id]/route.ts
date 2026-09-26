import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import { resolveRequestId, REQUEST_ID_HEADER } from '@agentic/observability';
import { withRequestIdHeader } from '@/lib/requestId';
import { emitRateLimitAudit } from '@/lib/auditHelpers';
import {
  checkMembership,
  findTaskById,
  findWorkflowRunByTaskId,
} from '@agentic/database';
import {
  checkRateLimit,
  getTaskGetLimit,
  buildRateLimitedResponse,
} from '@/lib/rateLimit';

const ROUTE_KEY = 'GET /api/tasks/[id]';

const uuidSchema = z.string().uuid();

async function handleGet(
  request: Request,
  requestId: string,
  { params }: { params: { id: string } }
): Promise<Response> {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const { searchParams } = new URL(request.url);
    const organizationId = searchParams.get('organizationId');
    const auditOrgId =
      typeof organizationId === 'string' ? organizationId : undefined;

    const rl = checkRateLimit(user.id, ROUTE_KEY, getTaskGetLimit());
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

    const idParse = uuidSchema.safeParse(params.id);
    if (!idParse.success) {
      return apiError('VALIDATION_ERROR', 'id must be a UUID', 400);
    }

    const orgParse = uuidSchema.safeParse(organizationId);
    if (!orgParse.success) {
      return apiError('VALIDATION_ERROR', 'organizationId query parameter must be a UUID', 400);
    }

    const membership = await checkMembership(user.id, orgParse.data);
    if (!membership.isMember) {
      return apiError('FORBIDDEN', 'Not a member of this organization.', 403);
    }

    const task = await findTaskById(idParse.data, orgParse.data);
    if (!task) {
      return apiError('NOT_FOUND', 'Task not found.', 404);
    }

    const workflowRun = await findWorkflowRunByTaskId(task.id, orgParse.data);

    return Response.json({ task, workflowRun });
  } catch (err) {
    console.error('Task retrieval error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}

export async function GET(
  request: Request,
  ctx: { params: { id: string } }
): Promise<Response> {
  const { id: requestId } = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
  const response = await handleGet(request, requestId, ctx);
  return withRequestIdHeader(response, requestId);
}
