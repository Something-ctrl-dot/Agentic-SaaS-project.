import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import { resolveRequestId, REQUEST_ID_HEADER } from '@agentic/observability';
import { withRequestIdHeader } from '@/lib/requestId';
import { emitRateLimitAudit } from '@/lib/auditHelpers';
import {
  checkMembership,
  findTaskById,
  requestCancellation,
} from '@agentic/database';
import {
  checkRateLimit,
  getCancelLimit,
  buildRateLimitedResponse,
} from '@/lib/rateLimit';

const ROUTE_KEY = 'POST /api/tasks/[id]/cancel';

const uuidSchema = z.string().uuid();

const cancelBodySchema = z.object({
  organizationId: uuidSchema,
});

async function handlePost(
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

    const rawBody = await request.json().catch(() => ({}));
    const body: Record<string, unknown> =
      typeof rawBody === 'object' && rawBody !== null
        ? (rawBody as Record<string, unknown>)
        : {};
    const auditOrgId =
      typeof body.organizationId === 'string' ? body.organizationId : undefined;

    const rl = checkRateLimit(user.id, ROUTE_KEY, getCancelLimit());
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

    const bodyParse = cancelBodySchema.safeParse(body);
    if (!bodyParse.success) {
      const firstError = bodyParse.error.errors[0];
      return apiError('VALIDATION_ERROR', firstError?.message || 'Invalid body', 400);
    }

    const { organizationId } = bodyParse.data;

    const membership = await checkMembership(user.id, organizationId);
    if (!membership.isMember) {
      return apiError('FORBIDDEN', 'Not a member of this organization.', 403);
    }

    const task = await findTaskById(idParse.data, organizationId);
    if (!task) {
      return apiError('NOT_FOUND', 'Task not found.', 404);
    }

    const result = await requestCancellation(idParse.data, organizationId, {
      requestId,
      actorUserId: user.id,
    });
    if (!result) {
      return apiError('NOT_FOUND', 'Task not found.', 404);
    }

    const terminalStatuses = ['COMPLETED', 'FAILED', 'CANCELLED'];
    const isTerminal = terminalStatuses.includes(result.task.status);
    const httpStatus = isTerminal ? 200 : 202;

    return Response.json(
      { task: result.task, transitioned: result.transitioned },
      { status: httpStatus }
    );
  } catch (err) {
    console.error('Task cancellation error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}

export async function POST(
  request: Request,
  ctx: { params: { id: string } }
): Promise<Response> {
  const { id: requestId } = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
  const response = await handlePost(request, requestId, ctx);
  return withRequestIdHeader(response, requestId);
}
