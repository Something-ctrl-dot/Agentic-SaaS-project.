import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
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

const uuidSchema = z.string().uuid();

const cancelBodySchema = z.object({
  organizationId: uuidSchema,
});

export async function POST(
  request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const rl = checkRateLimit(user.id, 'POST /api/tasks/[id]/cancel', getCancelLimit());
    if (!rl.allowed) {
      return buildRateLimitedResponse(rl);
    }

    const idParse = uuidSchema.safeParse(params.id);
    if (!idParse.success) {
      return apiError('VALIDATION_ERROR', 'id must be a UUID', 400);
    }

    const rawBody = await request.json().catch(() => ({}));
    const bodyParse = cancelBodySchema.safeParse(rawBody);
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

    const result = await requestCancellation(idParse.data, organizationId);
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
